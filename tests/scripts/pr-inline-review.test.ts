// Tests of skills/interrogate/scripts/pr-inline-review.mjs: the inline review payload built from interrogate findings,
// the outbound gate, the fingerprint de-duplication and the publication switch. `gh` and the scanner are injected, so no
// request leaves the test process; the gh stub records every call and the payload of every write.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fingerprint,
  globMatches,
  loadScanConfig,
  parseLocation,
  runInlineReview,
  scanText,
  skipPatterns,
} from '../../skills/interrogate/scripts/pr-inline-review.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ENABLED = { OMC_PR_INLINE_PUBLISH: '1' };
const BASE = 'fedcba9876543210fedcba9876543210fedcba98';

// The new side of src/a.ts holds lines 8 to 17; lines 10 to 14 are added. src/gen/x.ts is a new file.
const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -8,5 +8,10 @@ export function a() {',
  ' l8',
  ' l9',
  '+l10',
  '+l11',
  '+l12',
  '+l13',
  '+l14',
  ' l15',
  ' l16',
  ' l17',
  'diff --git a/src/gen/x.ts b/src/gen/x.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/gen/x.ts',
  '@@ -0,0 +1,3 @@',
  '+g1',
  '+g2',
  '+g3',
  '',
].join('\n');

// What `gh pr diff --patch` returns: a format-patch mailbox, one patch per commit, hunks relative to that commit's parent.
// This commit adds lines 10 to 18 of src/a.ts; the combined diff (PATCH) ends at line 17, so line 18 is not in the PR diff.
const MAILBOX = [
  'From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001',
  'From: Author <author@example.com>',
  'Subject: [PATCH 1/1] add lines 10 to 18',
  '',
  '---',
  ' src/a.ts | 9 +++++++++',
  ' 1 file changed, 9 insertions(+)',
  '',
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..3333333 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -8,2 +8,11 @@ export function a() {',
  ' l8',
  ' l9',
  '+m10',
  '+m11',
  '+m12',
  '+m13',
  '+m14',
  '+m15',
  '+m16',
  '+m17',
  '+m18',
  '-- ',
  '2.43.0',
  '',
].join('\n');

const BLOCKER = {
  severity: 'blocker',
  claim: 'Crash on empty input',
  location: 'src/a.ts:12',
  command: 'npm test -- a',
  actualOutput: 'throws',
  expectedOutput: 'returns []',
  intendedBehavior: 'empty input is valid',
  reviewers: ['claude', 'codex'],
};
const OFF_DIFF = { severity: 'major', claim: 'Off-diff problem', location: 'src/a.ts:40', reviewers: ['gemini'] };
const GENERATED = { severity: 'minor', claim: 'Generated file issue', location: 'src/gen/x.ts:3' };
const NO_LINE = { severity: 'minor', claim: 'Description only problem', location: 'opis bez linii' };

type Call = string[];

interface Harness {
  dir: string;
  calls: Call[];
  posted: Record<string, unknown>[];
  gh: (args: Call) => string;
  git: (args: Call) => string;
  baseReview: string | null;
  head: string;
  repo: { head: string; tracked: string[]; untracked: string[] };
}

function setup(options: {
  findings: unknown[];
  comments?: unknown[];
  reviews?: unknown[];
  failPost?: boolean;
}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'pr-inline-review-'));
  writeFileSync(join(dir, 'findings.json'), JSON.stringify({ verdict: 'block', reviewedSha: SHA, findings: options.findings }));
  // The checkout's own REVIEW.md skips everything: the script must not read it.
  writeFileSync(join(dir, 'REVIEW.md'), '# Review\n\n## Skip\n\n- *\n');
  const harness: Harness = {
    dir,
    calls: [],
    posted: [],
    baseReview: '# Review\n\n## Skip\n\n- src/gen/\n',
    head: SHA,
    repo: { head: SHA, tracked: [], untracked: [] },
    git: (args: Call): string => {
      if (args[0] === 'rev-parse') return `${harness.repo.head}\n`;
      if (args[0] === 'diff') return harness.repo.tracked.map((path) => `${path}\0`).join('');
      if (args[0] === 'ls-files') return harness.repo.untracked.map((path) => `${path}\0`).join('');
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    gh: (args: Call): string => {
      harness.calls.push(args);
      if (args[0] === 'pr' && args[1] === 'diff') return PATCH;
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: harness.head, baseRefOid: BASE });
      if (args[0] === 'api' && (args[1] ?? '').includes('/contents/REVIEW.md')) {
        if (harness.baseReview === null) throw new Error('gh: Not Found (HTTP 404)');
        return JSON.stringify({ content: Buffer.from(harness.baseReview).toString('base64'), encoding: 'base64' });
      }
      if (args.includes('--method')) {
        if (options.failPost === true) throw new Error('connection reset');
        const file = args[args.indexOf('--input') + 1];
        harness.posted.push(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>);
        return '{}';
      }
      const endpoint = args.find((arg) => arg.includes('/pulls/7/')) ?? '';
      const rows = endpoint.endsWith('/comments') ? options.comments ?? [] : options.reviews ?? [];
      return rows.map((row) => JSON.stringify(row)).join('\n');
    },
  };
  return harness;
}

function run(harness: Harness, argv: string[], options: { env?: Record<string, string>; scan?: typeof scanText; cwd?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return runInlineReview(
    [join(harness.dir, 'findings.json'), '--pr', '7', '--repo', 'o/r', ...argv],
    {
      cwd: options.cwd ?? harness.dir,
      env: options.env ?? {},
      gh: harness.gh,
      git: harness.git,
      scanText: options.scan ?? (() => []),
      loadConfig: () => ({ orgMarkers: [], allowPrivateDocUrls: [], privatePaths: [] }),
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
    },
  ).then((code) => ({ code, stdout: out.join(''), stderr: err.join('') }));
}

const dirs: string[] = [];
beforeEach(() => {
  dirs.length = 0;
});
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function track(harness: Harness): Harness {
  dirs.push(harness.dir);
  return harness;
}

// Replaces the PR diff of a harness; every other gh call is answered as before.
function withPatch(harness: Harness, patch: string): Harness {
  const base = harness.gh;
  harness.gh = (args: Call): string => (args[0] === 'pr' && args[1] === 'diff' ? patch : base(args));
  return harness;
}

// Commentable new lines are 3, 4, 19, 20 and 21. Line 5 is not (old5 was deleted), nor is line 22 (past the last hunk).
// The middle hunk deletes one line and adds none.
const DELETIONS = [
  'diff --git a/src/b.ts b/src/b.ts',
  'index 1111111..2222222 100644',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -3,4 +3,2 @@ x',
  ' k3',
  '-old4',
  '-old5',
  ' k6',
  '@@ -12,1 +10,0 @@',
  '-old12',
  '@@ -20,2 +19,3 @@ y',
  ' k20',
  '+new21',
  ' k21',
  '',
].join('\n');

function writes(harness: Harness): Call[] {
  return harness.calls.filter((call) => call.includes('--method'));
}

// The trial of the same harness, and the --approved argument that carries its payloadSha256.
async function approve(harness: Harness, options: { scan?: typeof scanText } = {}): Promise<string[]> {
  const trial = await run(harness, [], options);
  expect(trial.code, trial.stderr).toBe(0);
  return ['--approved', (JSON.parse(trial.stdout) as { payloadSha256: string }).payloadSha256];
}

describe('pr-inline-review: payload in trial mode', () => {
  it('posts nothing: an in-diff finding is an inline comment, the rest go to the summary with a reason', async () => {
    const harness = track(setup({ findings: [BLOCKER, OFF_DIFF, GENERATED, NO_LINE] }));
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    expect(writes(harness)).toEqual([]);

    const report = JSON.parse(result.stdout) as {
      mode: string;
      new: number;
      persistent: number;
      payload: { event: string; commit_id: string; body: string; comments: Record<string, unknown>[] };
    };
    expect(report.mode).toBe('trial');
    expect(report.payload.event).toBe('COMMENT');
    expect(report.payload.commit_id).toBe(SHA);
    expect(report.payload.comments).toHaveLength(1);
    expect(report.payload.comments[0]).toMatchObject({ path: 'src/a.ts', line: 12, side: 'RIGHT' });
    expect(String(report.payload.comments[0].body)).toMatch(/<!-- omc-interrogate:[0-9a-f]{16} -->/);
    expect(report.payload.body).toContain('src/a.ts:40');
    expect(report.payload.body).toContain('outside the diff');
    expect(report.payload.body).toContain('no line');
    expect(JSON.stringify(report.payload)).not.toContain('src/gen/x.ts');
    expect(report.new).toBe(3);
    expect(report.persistent).toBe(0);
  });

  it('the line map reads the combined PR diff, not the per-commit mailbox that --patch returns', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, location: 'src/a.ts:18' }] }));
    const combined = harness.gh;
    harness.gh = (args: Call): string =>
      args[0] === 'pr' && args[1] === 'diff' && args.includes('--patch') ? MAILBOX : combined(args);
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);

    const report = JSON.parse(result.stdout) as { payload: { comments: unknown[]; body: string } };
    expect(report.payload.comments).toEqual([]);
    expect(report.payload.body).toContain('src/a.ts:18');
    expect(report.payload.body).toContain('outside the diff');
  });

  it('a range fully in the diff is an inline comment with start_line and start_side; a range past the edge goes to the summary', async () => {
    const harness = track(
      setup({
        findings: [
          { ...BLOCKER, location: 'src/a.ts:10-14' },
          { ...OFF_DIFF, location: 'src/a.ts:15-19' },
        ],
      }),
    );
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[]; body: string } };
    expect(report.payload.comments).toEqual([
      expect.objectContaining({ path: 'src/a.ts', start_line: 10, start_side: 'RIGHT', line: 14, side: 'RIGHT' }),
    ]);
    expect(report.payload.body).toContain('src/a.ts:15-19, outside the diff');
  });

  it('a hunk with deletions and a second hunk: only added and context lines of the new side are commentable', async () => {
    const harness = withPatch(
      track(
        setup({
          findings: [
            { severity: 'minor', claim: 'Context line', location: 'src/b.ts:4' },
            { severity: 'minor', claim: 'Deleted neighbour', location: 'src/b.ts:5' },
            { severity: 'minor', claim: 'Added line of the second hunk', location: 'src/b.ts:20' },
            { severity: 'minor', claim: 'Past the last hunk', location: 'src/b.ts:22' },
          ],
        }),
      ),
      DELETIONS,
    );
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[]; body: string } };
    expect(report.payload.comments.map((comment) => comment.line)).toEqual([4, 20]);
    expect(report.payload.body).toContain('src/b.ts:5, outside the diff');
    expect(report.payload.body).toContain('src/b.ts:22, outside the diff');
  });

  it('a finding that repeats an earlier one in the same run (same path and claim) is counted as a duplicate, not sent twice', async () => {
    const harness = track(setup({ findings: [BLOCKER, { ...BLOCKER, location: 'src/a.ts:14' }] }));
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { new: number; duplicates: number; payload: { comments: unknown[] } };
    expect(report).toMatchObject({ new: 1, duplicates: 1 });
    expect(report.payload.comments).toHaveLength(1);
  });

  it('an absolute location under the working tree is made repo-relative; the local root never reaches the payload', async () => {
    const harness = track(setup({ findings: [] }));
    const root = harness.dir;
    writeFileSync(
      join(root, 'findings.json'),
      JSON.stringify({
        verdict: 'block',
        reviewedSha: SHA,
        findings: [
          { ...BLOCKER, location: `${root}/src/a.ts:12` },
          { ...OFF_DIFF, location: `${root}/src/a.ts:40` },
        ],
      }),
    );
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[]; body: string } };
    expect(report.payload.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 12 })]);
    expect(report.payload.body).toContain('src/a.ts:40, outside the diff');
    expect(JSON.stringify(report.payload)).not.toContain(root);
  });

  it('a Skip section that covers every finding is reported on stderr, and the run still exits 0', async () => {
    const harness = track(setup({ findings: [BLOCKER, OFF_DIFF] }));
    harness.baseReview = '# Review\n\n## Skip\n\n- *\n';
    const result = await run(harness, []);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('warning');
    expect(JSON.parse(result.stdout)).toMatchObject({ new: 0, omitted: 2 });
  });

  it('without --repo the calls use the {owner}/{repo} placeholder', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const out: string[] = [];
    const code = await runInlineReview([join(harness.dir, 'findings.json'), '--pr', '7'], {
      cwd: harness.dir,
      env: {},
      gh: harness.gh,
      git: harness.git,
      scanText: () => [],
      loadConfig: () => ({ orgMarkers: [], allowPrivateDocUrls: [], privatePaths: [] }),
      out: (text: string) => out.push(text),
      err: () => {},
    });
    expect(code).toBe(0);
    expect(harness.calls.some((call) => call.includes('-R'))).toBe(false);
    expect(harness.calls.filter((call) => call[0] === 'api').map((call) => call[1])).toEqual([
      `repos/{owner}/{repo}/contents/REVIEW.md?ref=${BASE}`,
      'repos/{owner}/{repo}/pulls/7/comments',
      'repos/{owner}/{repo}/pulls/7/reviews',
    ]);
    const report = JSON.parse(out.join('')) as { payload: { comments: unknown[] } };
    expect(report.payload.comments).toHaveLength(1);
  });

  it('a gate hit stops the trial with exit 1 and prints no payload', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, claim: 'token ghp_leaked' }] }));
    const result = await run(harness, [], {
      scan: (text: string) => (text.includes('ghp_') ? [{ category: 'credential', line: 1, reason: 'x' }] : []),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('ghp_');
    expect(result.stderr).toContain('credential');
  });
});

describe('pr-inline-review: publication switch', () => {
  it('--post without OMC_PR_INLINE_PUBLISH=1 exits 2 and calls no gh at all', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const result = await run(harness, ['--post'], { env: { OMC_PR_INLINE_PUBLISH: '0' } });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('publication disabled');
    expect(harness.calls).toEqual([]);
  });

  it('with the switch on, --post sends the approved payload to pulls/N/reviews', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const approved = await approve(harness);
    const result = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(result.code, result.stderr).toBe(0);
    expect(writes(harness)).toHaveLength(1);
    expect(writes(harness)[0].join(' ')).toContain('repos/o/r/pulls/7/reviews');
    expect(harness.posted).toHaveLength(1);
    expect(harness.posted[0]).toMatchObject({ event: 'COMMENT', commit_id: SHA });
    expect(harness.posted[0].comments).toHaveLength(1);
  });
});

describe('pr-inline-review: outbound gate', () => {
  it('a credential hit exits 1, nothing is written, and the value is not echoed', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, claim: 'token ghp_leaked' }] }));
    const result = await run(harness, ['--post'], {
      env: ENABLED,
      scan: (text: string) => (text.includes('ghp_') ? [{ category: 'credential', line: 1, reason: 'x' }] : []),
    });
    expect(result.code).toBe(1);
    expect(writes(harness)).toEqual([]);
    expect(result.stderr).toContain('outbound gate refused finding 1, field claim');
    expect(result.stderr).not.toContain('ghp_');
  });

  it('a scanner that throws fails closed: exit 1, nothing is written', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const result = await run(harness, ['--post'], {
      env: ENABLED,
      scan: () => {
        throw new Error('scanner broke');
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('outbound gate failed for finding 1');
    expect(writes(harness)).toEqual([]);
  });

  it('a claim with a 40-character commit SHA and no hit goes through', async () => {
    const claim = `Commit ${SHA} changes the parser`;
    const harness = track(setup({ findings: [{ ...BLOCKER, claim }] }));
    const approved = await approve(harness, { scan: () => [] });
    const result = await run(harness, ['--post', ...approved], { env: ENABLED, scan: () => [] });
    expect(result.code, result.stderr).toBe(0);
    expect(harness.posted).toHaveLength(1);
  });

  it('the default scanner blocks a provider token and passes a commit SHA', () => {
    const config = { orgMarkers: [], allowPrivateDocUrls: [], privatePaths: [] };
    expect(scanText(`token ghp_${'A'.repeat(36)}`, config).length).toBeGreaterThan(0);
    expect(scanText(`commit ${SHA}`, config)).toEqual([]);
  });

  it('loadScanConfig reads the rules from the Claude config directory, not from the project', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'pr-inline-config-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'pr-inline-project-'));
    dirs.push(configDir, projectDir);
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ publicBoundary: { orgMarkers: ['Acme-Internal'] } }));
      writeFileSync(join(projectDir, '.omc-config.json'), JSON.stringify({ publicBoundary: { orgMarkers: ['Project-Only'] } }));
      expect(loadScanConfig({ cwd: projectDir }).orgMarkers).toEqual(['Acme-Internal']);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
});

describe('pr-inline-review: default outbound gate wiring', () => {
  // Nothing is injected here: the real scanner and the rules of CLAUDE_CONFIG_DIR decide what may leave.
  const GHP = `ghp_${'A'.repeat(36)}`;
  let configDir = '';
  let previous: string | undefined;
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'pr-inline-config-'));
    dirs.push(configDir);
    previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });

  function runDefault(harness: Harness, argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    return runInlineReview([join(harness.dir, 'findings.json'), '--pr', '7', '--repo', 'o/r', ...argv], {
      cwd: harness.dir,
      env: ENABLED,
      gh: harness.gh,
      git: harness.git,
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
    }).then((code) => ({ code, stdout: out.join(''), stderr: err.join('') }));
  }

  it('the comment gate refuses a provider token in a claim, names the finding and the field, and writes nothing', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, claim: `token ${GHP}` }] }));
    const result = await runDefault(harness, ['--post']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('finding 1, field claim');
    expect(result.stderr).not.toContain(GHP);
    expect(writes(harness)).toEqual([]);
  });

  it('the summary gate refuses a token in an item outside the diff', async () => {
    const harness = track(setup({ findings: [{ ...OFF_DIFF, claim: `token ${GHP}` }] }));
    const result = await runDefault(harness, ['--post']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('finding 1, field claim');
    expect(writes(harness)).toEqual([]);
  });

  it('the header gate refuses a token in the verdict', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    writeFileSync(join(harness.dir, 'findings.json'), JSON.stringify({ verdict: `block ${GHP}`, reviewedSha: SHA, findings: [BLOCKER] }));
    const result = await runDefault(harness, ['--post']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('the review header, field verdict');
    expect(writes(harness)).toEqual([]);
  });

  it('clean text passes the real gate, and an org marker in the Claude config directory refuses it', async () => {
    const clean = track(setup({ findings: [BLOCKER, OFF_DIFF, NO_LINE] }));
    const trial = await runDefault(clean, []);
    const approved = (JSON.parse(trial.stdout) as { payloadSha256: string }).payloadSha256;
    const passed = await runDefault(clean, ['--post', '--approved', approved]);
    expect(passed.code, passed.stderr).toBe(0);
    expect(writes(clean)).toHaveLength(1);

    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ publicBoundary: { orgMarkers: ['Acme-Internal'] } }));
    const marked = track(setup({ findings: [{ ...BLOCKER, claim: 'Acme-Internal service crashes on empty input' }] }));
    const refused = await runDefault(marked, ['--post']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('org_marker');
    expect(writes(marked)).toEqual([]);
  });

  it('a refusal names the finding and the field that holds the hit, never the path', async () => {
    const harness = track(setup({ findings: [BLOCKER, { ...BLOCKER, claim: 'Second crash', command: 'cat /home/user/notes.txt' }] }));
    const result = await runDefault(harness, ['--post']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('finding 2, field command');
    expect(result.stderr).not.toContain('/home/user');
    expect(writes(harness)).toEqual([]);
  });
});

describe('pr-inline-review: PR head and reviewed files', () => {
  it('a local HEAD that is not the PR head stops trial and post alike, and sends nothing', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    harness.repo.head = 'a'.repeat(40);
    const trial = await run(harness, []);
    expect(trial.code).toBe(1);
    expect(trial.stdout).toBe('');
    expect(trial.stderr).toContain('is not the PR head');
    const post = await run(harness, ['--post'], { env: ENABLED });
    expect(post.code).toBe(1);
    expect(post.stderr).toContain('is not the PR head');
    expect(writes(harness)).toEqual([]);
  });

  it('an uncommitted change to a reviewed file, tracked or untracked, stops the run', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    harness.repo.tracked = ['src/a.ts'];
    const tracked = await run(harness, ['--post'], { env: ENABLED });
    expect(tracked.code).toBe(1);
    expect(tracked.stderr).toContain('uncommitted changes (src/a.ts)');
    harness.repo.tracked = [];
    harness.repo.untracked = ['src/gen/x.ts'];
    const untracked = await run(harness, ['--post'], { env: ENABLED });
    expect(untracked.code).toBe(1);
    expect(untracked.stderr).toContain('src/gen/x.ts');
    expect(writes(harness)).toEqual([]);
  });

  it('a change to a file the review does not cover does not stop it', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    harness.repo.tracked = ['README.md'];
    harness.repo.untracked = ['notes/scratch.txt'];
    const approved = await approve(harness);
    const result = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(result.code, result.stderr).toBe(0);
    expect(writes(harness)).toHaveLength(1);
  });
});

describe('pr-inline-review: Skip section', () => {
  it('the globs come from the base branch REVIEW.md, not from the checkout', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    harness.baseReview = null;
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ new: 1, omitted: 0 });
  });

  it('a glob in the base REVIEW.md leaves the finding out', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    harness.baseReview = '# Review\n\n## Skip\n\n- src/a.ts\n';
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ new: 0, omitted: 1 });
  });
});

describe('pr-inline-review: working-tree paths', () => {
  it('a Windows absolute location under the working tree is published repo-relative', async () => {
    const harness = track(setup({ findings: [] }));
    const native = harness.dir.split('/').join('\\');
    writeFileSync(
      join(harness.dir, 'findings.json'),
      JSON.stringify({
        verdict: 'block',
        reviewedSha: SHA,
        findings: [
          { ...BLOCKER, location: `${native}\\src\\a.ts:12` },
          { ...OFF_DIFF, location: `${native}\\src\\a.ts:40` },
        ],
      }),
    );
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[]; body: string } };
    expect(report.payload.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 12 })]);
    expect(report.payload.body).toContain('src/a.ts:40, outside the diff');
    const sent = JSON.stringify(report.payload);
    expect(sent).not.toContain(harness.dir);
    expect(sent).not.toContain(native);
  });

  it('a relative location written with backslashes is the same repo-relative path', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, location: 'src\\a.ts:12' }] }));
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[] } };
    expect(report.payload.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 12 })]);
  });

  it('the command and the actual output lose the working-tree prefix, written with either separator', async () => {
    const harness = track(setup({ findings: [] }));
    const native = harness.dir.split('/').join('\\');
    writeFileSync(
      join(harness.dir, 'findings.json'),
      JSON.stringify({
        verdict: 'block',
        reviewedSha: SHA,
        findings: [{ ...BLOCKER, command: `node ${harness.dir}/repro.mjs`, actualOutput: `at ${native}\\src\\a.ts:12` }],
      }),
    );
    const result = await run(harness, []);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { payload: { comments: Record<string, unknown>[] } };
    const body = String(report.payload.comments[0].body);
    expect(body).toContain('node repro.mjs');
    expect(body).toContain('at src\\a.ts:12');
    expect(JSON.stringify(report.payload)).not.toContain(harness.dir);
  });
});

describe('pr-inline-review: de-duplication', () => {
  it('a finding whose fingerprint is already on the PR is persistent and nothing is written', async () => {
    const existing = {
      body: `still there\n<!-- omc-interrogate:${fingerprint('src/a.ts', BLOCKER.claim)} -->`,
      path: 'src/a.ts',
    };
    const harness = track(setup({ findings: [BLOCKER], comments: [existing] }));
    const approved = await approve(harness);
    const result = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { persistent: number; new: number };
    expect(report).toMatchObject({ persistent: 1, new: 0 });
    expect(writes(harness)).toEqual([]);
  });

  it('a summary item already on the PR (marker in an earlier review body) is not repeated', async () => {
    const review = { body: `<!-- omc-interrogate:${fingerprint('opis bez linii', NO_LINE.claim)} -->` };
    const harness = track(setup({ findings: [NO_LINE], reviews: [review] }));
    const result = await run(harness, [], {});
    expect(JSON.parse(result.stdout)).toMatchObject({ persistent: 1, new: 0 });
  });
});

describe('pr-inline-review: failed write', () => {
  it('a failed write reports an unknown write state and is not retried', async () => {
    const harness = track(setup({ findings: [BLOCKER], failPost: true }));
    const approved = await approve(harness);
    const result = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('write state unknown');
    expect(writes(harness)).toHaveLength(1);
  });
});

describe('pr-inline-review: reviewed commit and approved payload', () => {
  const PUSHED = 'b'.repeat(40);

  it('findings reviewed at an older commit than the PR head stop trial and post alike, even after an approved trial', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const approved = await approve(harness);
    harness.head = PUSHED;
    harness.repo.head = PUSHED;
    const trial = await run(harness, []);
    expect(trial.code).toBe(1);
    expect(trial.stdout).toBe('');
    expect(trial.stderr).toContain('findings were reviewed at 0123456, the PR head is bbbbbbb');
    const post = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(post.code).toBe(1);
    expect(post.stderr).toContain('were reviewed at 0123456');
    expect(writes(harness)).toEqual([]);
  });

  it('a findings file without reviewedSha is refused before any diff or write, in trial and post alike', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    writeFileSync(join(harness.dir, 'findings.json'), JSON.stringify({ verdict: 'block', findings: [BLOCKER] }));
    const trial = await run(harness, []);
    expect(trial.code).toBe(1);
    expect(trial.stdout).toBe('');
    expect(trial.stderr).toContain('has no reviewedSha');
    expect(harness.calls.filter((call) => call[0] === 'api' || call[1] === 'diff')).toEqual([]);
    const post = await run(harness, ['--post', '--approved', 'a'.repeat(64)], { env: ENABLED });
    expect(post.code).toBe(1);
    expect(post.stderr).toContain('has no reviewedSha');
    expect(writes(harness)).toEqual([]);
  });

  it('a commit pushed after the trial, with the findings re-recorded at it, still fails the approved payload', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const approved = await approve(harness);
    harness.head = PUSHED;
    harness.repo.head = PUSHED;
    writeFileSync(join(harness.dir, 'findings.json'), JSON.stringify({ verdict: 'block', reviewedSha: PUSHED, findings: [BLOCKER] }));
    const post = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(post.code).toBe(1);
    expect(post.stderr).toContain('differs from the approved trial');
    expect(writes(harness)).toEqual([]);
  });

  it('findings edited after the trial change the payload, so --post with the trial hash is refused', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const approved = await approve(harness);
    writeFileSync(
      join(harness.dir, 'findings.json'),
      JSON.stringify({ verdict: 'block', reviewedSha: SHA, findings: [{ ...BLOCKER, claim: 'Crash on empty input, reworded' }] }),
    );
    const post = await run(harness, ['--post', ...approved], { env: ENABLED });
    expect(post.code).toBe(1);
    expect(post.stderr).toContain('differs from the approved trial');
    expect(writes(harness)).toEqual([]);
  });

  it('--post with the approved hash sends exactly the trial payload', async () => {
    const harness = track(setup({ findings: [BLOCKER, OFF_DIFF] }));
    const trial = await run(harness, []);
    const report = JSON.parse(trial.stdout) as { payloadSha256: string; payload: unknown };
    expect(report.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    const post = await run(harness, ['--post', '--approved', report.payloadSha256], { env: ENABLED });
    expect(post.code, post.stderr).toBe(0);
    expect(harness.posted).toEqual([report.payload]);
  });

  it('--post without --approved sends nothing', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const result = await run(harness, ['--post'], { env: ENABLED });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--approved is missing');
    expect(writes(harness)).toEqual([]);
  });

  it('a malformed --approved is a usage error and sends nothing', async () => {
    const harness = track(setup({ findings: [BLOCKER] }));
    const result = await run(harness, ['--post', '--approved', 'not-a-hash'], { env: ENABLED });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--approved needs');
    expect(writes(harness)).toEqual([]);
  });
});

describe('pr-inline-review: one-word working-tree root', () => {
  it('a root such as /app is cut only where a whole path starts; a path that merely contains the word keeps it', async () => {
    const harness = track(setup({ findings: [] }));
    writeFileSync(
      join(harness.dir, 'findings.json'),
      JSON.stringify({
        verdict: 'block',
        reviewedSha: SHA,
        findings: [
          { ...BLOCKER, command: 'cat src/app/page.tsx', expectedOutput: 'curl localhost:3000/api/app/users', actualOutput: 'read /app/src/a.ts' },
        ],
      }),
    );
    const out: string[] = [];
    const code = await runInlineReview([join(harness.dir, 'findings.json'), '--pr', '7', '--repo', 'o/r'], {
      cwd: '/app',
      env: {},
      gh: harness.gh,
      git: harness.git,
      scanText: () => [],
      loadConfig: () => ({ orgMarkers: [], allowPrivateDocUrls: [], privatePaths: [] }),
      out: (text: string) => out.push(text),
      err: () => {},
    });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('')) as { payload: { comments: { body: string }[] } };
    const body = report.payload.comments[0].body;
    expect(body).toContain('Reproduction: `cat src/app/page.tsx`');
    expect(body).toContain('Expected: curl localhost:3000/api/app/users');
    expect(body).toContain('Actual: read src/a.ts');
  });

  it('a flag glued to the root is cut: -I/app/include publishes as -Iinclude, and src/app/ is still kept', async () => {
    const harness = track(
      setup({ findings: [{ ...BLOCKER, command: 'gcc -I/app/include src/app/a.c', actualOutput: '/app/src/a.ts failed' }] }),
    );
    const out: string[] = [];
    const code = await runInlineReview([join(harness.dir, 'findings.json'), '--pr', '7', '--repo', 'o/r'], {
      cwd: '/app',
      env: {},
      gh: harness.gh,
      git: harness.git,
      scanText: () => [],
      loadConfig: () => ({ orgMarkers: [], allowPrivateDocUrls: [], privatePaths: [] }),
      out: (text: string) => out.push(text),
      err: () => {},
    });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('')) as { payload: { comments: { body: string }[] } };
    const body = report.payload.comments[0].body;
    expect(body).toContain('Reproduction: `gcc -Iinclude src/app/a.c`');
    expect(body).toContain('Actual: src/a.ts failed');
  });

  it('a one-word root standing alone is not cut outside a path: GET /app 404 stays', async () => {
    const harness = track(setup({ findings: [{ ...BLOCKER, command: 'ls /app', actualOutput: 'GET /app 404' }] }));
    const trial = await run(harness, [], { cwd: '/app' });
    expect(trial.code, trial.stderr).toBe(0);
    const body = (JSON.parse(trial.stdout) as { payload: { comments: { body: string }[] } }).payload.comments[0].body;
    expect(body).toContain('Reproduction: `ls /app`');
    expect(body).toContain('Actual: GET /app 404');
  });
});

describe('pr-inline-review: local root glued to a flag or a colour code', () => {
  // A longer root is cut wherever it occurs, so the local root is not published behind -I, -L or an ANSI code.
  const root = resolve('/home/alice/proj');

  async function bodyOf(command: string, actualOutput: string): Promise<string> {
    const harness = track(setup({ findings: [{ ...BLOCKER, command, actualOutput }] }));
    const trial = await run(harness, [], { cwd: root });
    expect(trial.code, trial.stderr).toBe(0);
    return (JSON.parse(trial.stdout) as { payload: { comments: { body: string }[] } }).payload.comments[0].body;
  }

  it('a root standing alone becomes `.`, also at the end of a text or before a sentence dot', async () => {
    const body = await bodyOf(`cd ${root} && rm -rf build`, `read ${root}.`);
    expect(body).toContain('Reproduction: `cd . && rm -rf build`');
    // The sentence dot after the root stays, so the output reads `..` where the root stood.
    expect(body).toContain('Actual: read ..');
    expect(body).not.toContain(root);
  });

  it('a name that goes on after the root is another name: @, ~, _, -, a digit and a letter stay', async () => {
    const names = ['@fix/a', '~/b', '_x/c', '-old/d', '1/e', 'é/f'];
    const body = await bodyOf(
      `ls ${names.map((name) => root + name).join(' ')}`,
      `read ${root}é/g`,
    );
    for (const name of names) expect(body).toContain(root + name);
    expect(body).toContain(`Actual: read ${root}é/g`);
  });

  it('-I directly before the root is cut: -I<root>/include publishes as -Iinclude', async () => {
    const body = await bodyOf(`gcc -I${join(root, 'include')} t.c`, 'throws');
    expect(body).toContain('Reproduction: `gcc -Iinclude t.c`');
    expect(body).not.toContain(root);
  });

  it('-L directly before the root is cut: -L<root>/lib publishes as -Llib', async () => {
    const body = await bodyOf(`gcc -L${join(root, 'lib')} t.c`, 'throws');
    expect(body).toContain('Reproduction: `gcc -Llib t.c`');
    expect(body).not.toContain(root);
  });

  it('a colour code before the root is cut and the code itself is kept', async () => {
    const body = await bodyOf('make', `\u001b[31m${join(root, 'src', 'a.ts')}: error`);
    expect(body).toContain('Actual: \u001b[31msrc/a.ts: error');
    expect(body).not.toContain(root);
  });
});

describe('pr-inline-review: helpers', () => {
  it('parses single lines and ranges; anything else has no line', () => {
    expect(parseLocation('src/a.ts:12')).toEqual({ path: 'src/a.ts', start: 12, end: undefined });
    expect(parseLocation('src/a.ts:10-14')).toEqual({ path: 'src/a.ts', start: 10, end: 14 });
    expect(parseLocation('opis bez linii')).toBeNull();
    expect(parseLocation('src/a.ts:14-10')).toBeNull();
  });

  it('a skip glob: * crosses slashes, ? is one character, [abc] is a class, a trailing slash holds descendants', () => {
    expect(globMatches('*.lock', 'a/b/c.lock')).toBe(true);
    expect(globMatches('docs/?.md', 'docs/a.md')).toBe(true);
    expect(globMatches('docs/?.md', 'docs/ab.md')).toBe(false);
    expect(globMatches('[ab].ts', 'a.ts')).toBe(true);
    expect(globMatches('[ab].ts', 'c.ts')).toBe(false);
    expect(globMatches('src/gen/', 'src/gen/x.ts')).toBe(true);
    expect(globMatches('src/gen/', 'src/generated.ts')).toBe(false);
  });

  it('reads the Skip section up to the next heading, dropping bullets and quotes', () => {
    const text = "# R\n\n## Skip\n\n- 'src/gen/'\n\"*.lock\"\n\n## Other\n- ignored/\n";
    expect(skipPatterns(text)).toEqual(['src/gen/', '*.lock']);
    expect(skipPatterns('# no section\n')).toEqual([]);
  });

  it('the fingerprint is 16 hex characters and ignores case and whitespace, not the path', () => {
    const base = fingerprint('src/a.ts', 'Crash on empty input');
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint('src/a.ts', '  crash   ON empty\ninput ')).toBe(base);
    expect(fingerprint('src/b.ts', 'Crash on empty input')).not.toBe(base);
  });

  it('a skip glob with many stars is decided quickly, and a plain match still holds', () => {
    const started = Date.now();
    expect(globMatches(`${'*a'.repeat(10)}b`, 'a'.repeat(40))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(globMatches('*a*b', 'xaxb')).toBe(true);
  });
});
