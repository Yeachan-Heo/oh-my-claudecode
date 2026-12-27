import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { classifyPrs, collectRepoRecap, prSizeLabel, type GhExecResult, type GhRunner, type OpenPr } from '../collect.js';
import { formatRepoRecapSummary } from '../../../cli/commands/repo-recap.js';

const ok = (stdout = ''): GhExecResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr: string, status = 1): GhExecResult => ({ status, stdout: '', stderr });

/**
 * Fake gh: the first route whose key is a prefix of the joined arguments
 * answers. Unmatched calls fail loudly so a test cannot pass on an unexpected
 * command. `calls` records every invocation for argument assertions.
 */
function fakeGh(routes: Array<[string, GhExecResult]>) {
  const calls: string[][] = [];
  const runner: GhRunner = (args) => {
    calls.push(args);
    const line = args.join(' ');
    const hit = routes.find(([prefix]) => line.startsWith(prefix));
    return hit ? hit[1] : fail(`unexpected gh call: ${line}`);
  };
  return { runner, calls };
}

function pr(number: number, author: string, additions: number, changedFiles: number, files: string[], extra: Partial<OpenPr> = {}): OpenPr {
  return {
    number,
    title: `PR ${number}`,
    author,
    createdAt: '2026-12-01T00:00:00Z',
    url: `https://github.com/o/r/pull/${number}`,
    additions,
    changedFiles,
    reviewDecision: null,
    isDraft: false,
    files,
    ...extra,
  };
}

const rawPr = (number: number, login: string, additions: number, changedFiles: number, paths: string[], extra: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  author: { login },
  createdAt: '2026-12-01T00:00:00Z',
  url: `https://github.com/o/r/pull/${number}`,
  additions,
  changedFiles,
  reviewDecision: '',
  isDraft: false,
  files: paths.map((path) => ({ path, additions: 1, deletions: 0 })),
  ...extra,
});

describe('prSizeLabel', () => {
  it('maps additions to the size bands with lower bounds inclusive', () => {
    expect(prSizeLabel(0)).toBe('XS');
    expect(prSizeLabel(49)).toBe('XS');
    expect(prSizeLabel(50)).toBe('S');
    expect(prSizeLabel(199)).toBe('S');
    expect(prSizeLabel(200)).toBe('M');
    expect(prSizeLabel(499)).toBe('M');
    expect(prSizeLabel(500)).toBe('L');
    expect(prSizeLabel(1000)).toBe('L');
    expect(prSizeLabel(1001)).toBe('XL');
  });
});

describe('classifyPrs', () => {
  it('flags a PR above 1000 additions as problematic and XL', () => {
    const [a] = classifyPrs([pr(1, 'bob', 1200, 4, ['a', 'b', 'c', 'd'])], new Set()).prs;
    expect(a.size).toBe('XL');
    expect(a.category).toBe('problematic');
    expect(a.problems).toEqual(['too large (+1200)']);
  });

  it('flags a PR with more than 10 changed files even when it is small', () => {
    const files = Array.from({ length: 12 }, (_, i) => `f${i}`);
    const [b] = classifyPrs([pr(2, 'bob', 100, 12, files)], new Set()).prs;
    expect(b.size).toBe('S');
    expect(b.category).toBe('problematic');
    expect(b.problems).toEqual(['too many files (12)']);
  });

  it('keeps a PR within both limits reviewable and drops the file list from the output', () => {
    const [c] = classifyPrs([pr(3, 'carol', 120, 4, ['a', 'b', 'c', 'd'])], new Set()).prs;
    expect(c.category).toBe('reviewable');
    expect(c.problems).toEqual([]);
    expect(c).not.toHaveProperty('files');
  });

  it('marks both PRs as overlapping when more than half of the smaller PR is shared', () => {
    const result = classifyPrs(
      [pr(10, 'carol', 20, 1, ['src/x.ts']), pr(11, 'dan', 30, 2, ['src/x.ts', 'src/y.ts'])],
      new Set(),
    ).prs;
    expect(result[0].overlaps).toEqual([11]);
    expect(result[1].overlaps).toEqual([10]);
    expect(result[0].category).toBe('problematic');
    expect(result[1].category).toBe('problematic');
    expect(result[0].problems).toEqual(['overlaps #11']);
  });

  it('does not report overlap at 25 percent shared files', () => {
    const result = classifyPrs(
      [pr(20, 'erin', 20, 4, ['a', 'b', 'c', 'd']), pr(21, 'frank', 20, 4, ['a', 'e', 'f', 'g'])],
      new Set(),
    ).prs;
    expect(result.map((p) => p.overlaps)).toEqual([[], []]);
    expect(result.map((p) => p.category)).toEqual(['reviewable', 'reviewable']);
  });

  it('treats CHANGES_REQUESTED as a problem', () => {
    const [d] = classifyPrs([pr(4, 'gina', 40, 1, ['a'], { reviewDecision: 'CHANGES_REQUESTED' })], new Set()).prs;
    expect(d.category).toBe('problematic');
    expect(d.problems).toEqual(['changes requested']);
  });

  it('categorizes PRs by an own author as own and reports their problems', () => {
    const [e] = classifyPrs([pr(5, 'me', 1500, 1, ['a'])], new Set(['me'])).prs;
    expect(e.category).toBe('own');
    expect(e.problems).toEqual(['too large (+1500)']);
  });

  it('lists an author with three or more open PRs as a cluster, smallest first', () => {
    const { clusters } = classifyPrs(
      [pr(30, 'x', 300, 1, ['a']), pr(31, 'x', 100, 1, ['b']), pr(32, 'x', 200, 1, ['c']), pr(33, 'y', 10, 1, ['d'])],
      new Set(),
    );
    expect(clusters).toEqual([{ author: 'x', count: 3, numbers: [31, 32, 30] }]);
  });
});

describe('collectRepoRecap', () => {
  const repoView = ok(JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' }));
  const openPrs = ok(JSON.stringify([
    rawPr(1, 'alice', 1200, 4, ['a', 'b', 'c', 'd']),
    rawPr(2, 'alice', 100, 12, Array.from({ length: 12 }, (_, i) => `f${i}`)),
  ]));
  const issues = ok(JSON.stringify([
    { number: 7, title: 'Crash', author: { login: 'bob' }, createdAt: '2026-12-02T00:00:00Z', url: 'https://github.com/o/r/issues/7', labels: [{ name: 'bug' }], assignees: [] },
  ]));
  const releases = ok(JSON.stringify([{ tagName: 'v1.2.0', name: 'v1.2.0', publishedAt: '2026-12-01T00:00:00Z', isPrerelease: false }]));
  const merged = ok(JSON.stringify([{ number: 90, title: 'Ship', author: { login: 'alice' }, mergedAt: '2026-11-30T00:00:00Z', url: 'https://github.com/o/r/pull/90' }]));
  const collaborators = ok('alice\nbob\n');

  const fullRoutes = (): Array<[string, GhExecResult]> => [
    ['repo view', repoView],
    ['pr list --state open', openPrs],
    ['issue list --state open', issues],
    ['release list', releases],
    ['pr list --state merged', merged],
    ['api repos/o/r/collaborators', collaborators],
  ];

  it('stops with a login hint when gh is not authenticated', () => {
    const { runner } = fakeGh([['repo view', fail('You are not logged into any GitHub hosts.')]]);
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/gh auth login/);
  });

  it('reads every source for the repository and classifies its open PRs', () => {
    const { runner } = fakeGh(fullRoutes());
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { data } = result;
    expect(data.repo).toEqual({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' });
    expect(data.pullRequests.prs.map((p) => [p.number, p.category, p.problems])).toEqual([
      [1, 'own', ['too large (+1200)']],
      [2, 'own', ['too many files (12)']],
    ]);
    expect(data.issues).toEqual([{ number: 7, title: 'Crash', author: 'bob', createdAt: '2026-12-02T00:00:00Z', url: 'https://github.com/o/r/issues/7', labels: ['bug'], assignees: [] }]);
    expect(data.releases).toEqual([{ tagName: 'v1.2.0', name: 'v1.2.0', publishedAt: '2026-12-01T00:00:00Z', isPrerelease: false }]);
    expect(data.mergedPullRequests.map((p) => p.number)).toEqual([90]);
    expect(data.ownAuthors).toEqual({ source: 'collaborators', logins: ['alice', 'bob'] });
  });

  it('passes --repo through to gh repo view and scopes later calls to the resolved name', () => {
    const { runner, calls } = fakeGh(fullRoutes());
    collectRepoRecap({ cwd: '/tmp', repo: 'o/r' }, runner);
    expect(calls.find((c) => c[0] === 'repo')).toEqual(['repo', 'view', 'o/r', '--json', 'nameWithOwner,url,hasIssuesEnabled']);
    expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'list').every((c) => c.slice(-2).join(' ') === '--repo github.com/o/r')).toBe(true);
  });

  it('reads a GitHub Enterprise repository from its own host, for every call', () => {
    const ghe = ok(JSON.stringify({ nameWithOwner: 'o/r', url: 'https://ghe.firma.com/o/r' }));
    const { runner, calls } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'repo view' ? [p, ghe] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    const repoCalls = calls.filter((c) => c[0] === 'pr' || c[0] === 'issue' || c[0] === 'release');
    expect(repoCalls.length).toBeGreaterThan(0);
    expect(repoCalls.every((c) => c.slice(-2).join(' ') === '--repo ghe.firma.com/o/r')).toBe(true);
    const apiCalls = calls.filter((c) => c[0] === 'api');
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(apiCalls.every((c) => c[c.indexOf('--hostname') + 1] === 'ghe.firma.com')).toBe(true);
  });

  it('skips the issue list and says so when the repository has issues turned off', () => {
    const forked = ok(JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r', hasIssuesEnabled: false }));
    const { runner, calls } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'repo view' ? [p, forked] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c[0] === 'issue')).toBe(false);
    expect(result.ok ? result.data.issuesDisabled : undefined).toBe(true);
    expect(result.ok ? result.data.issues : undefined).toEqual([]);
  });

  it('orders recently merged PRs by merge date, and asks gh for them by update time', () => {
    const merged = ok(JSON.stringify([
      { number: 2, title: 'Merged last week', author: { login: 'ben' }, mergedAt: '2026-12-10T10:00:00Z', url: 'https://github.com/o/r/pull/2' },
      { number: 1, title: 'Merged today', author: { login: 'ann' }, mergedAt: '2026-12-21T10:00:00Z', url: 'https://github.com/o/r/pull/1' },
    ]));
    const { runner, calls } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'pr list --state merged' ? [p, merged] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok ? result.data.mergedPullRequests.map((pr) => pr.number) : []).toEqual([1, 2]);
    expect(calls.find((c) => c[0] === 'pr' && c[3] === 'merged')).toContain('sort:updated-desc');
  });

  it('asks gh for releases without drafts', () => {
    const { runner, calls } = fakeGh(fullRoutes());
    collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(calls.find((c) => c[0] === 'release')).toContain('--exclude-drafts');
  });

  it('reads the full file list of a PR that gh cuts at 100 files', () => {
    const wide = ok(JSON.stringify([rawPr(7, 'alice', 10, 150, Array.from({ length: 100 }, (_, i) => `f${i}.ts`))]));
    const { runner, calls } = fakeGh([
      ...fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'pr list --state open' ? [p, wide] : [p, r])),
      ['api repos/o/r/pulls/7/files', ok('f100.ts\n')],
    ]);
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c[0] === 'api' && c[1] === 'repos/o/r/pulls/7/files')).toBe(true);
  });

  it('falls back to merged PR authors when collaborators is forbidden', () => {
    const { runner } = fakeGh([...fullRoutes().filter(([p]) => !p.startsWith('api')), ['api repos/o/r/collaborators', fail('HTTP 403: Must have push access', 1)]]);
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.ownAuthors.source).toBe('merged-authors');
    expect(result.data.ownAuthors.logins).toEqual(['alice']);
    expect(result.data.ownAuthors.note).toMatch(/403/);
    expect(result.data.pullRequests.prs.every((p) => p.category === 'own')).toBe(true);
  });

  it('reports a failing list call with the gh stderr', () => {
    const { runner } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'issue list --state open' ? [p, fail('rate limited')] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/rate limited/);
  });

  it('marks a list that reaches its gh limit as truncated', () => {
    const fiftyIssues = JSON.stringify(
      Array.from({ length: 50 }, (_, i) => ({
        number: i + 1,
        title: 'Issue',
        author: { login: 'bob' },
        createdAt: '2026-12-02T00:00:00Z',
        url: `https://github.com/o/r/issues/${i + 1}`,
        labels: [],
        assignees: [],
      })),
    );
    const { runner } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'issue list --state open' ? [p, ok(fiftyIssues)] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toEqual({ openPullRequests: false, openIssues: true });
  });

  it('marks the open PR list as truncated when it reaches its gh limit', () => {
    const fiftyPrs = JSON.stringify(Array.from({ length: 50 }, (_, i) => rawPr(i + 1, 'alice', 10, 1, ['a'])));
    const { runner } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'pr list --state open' ? [p, ok(fiftyPrs)] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toEqual({ openPullRequests: true, openIssues: false });
  });

  it('does not count an empty login from a deleted account as an own author or a PR author', () => {
    const deletedMerged = ok(JSON.stringify([{ number: 90, title: 'Old', author: null, mergedAt: '2026-11-30T00:00:00Z', url: 'https://github.com/o/r/pull/90' }]));
    const deletedOpen = ok(JSON.stringify([
      { number: 1, title: 'Ghost', author: null, createdAt: '2026-12-01T00:00:00Z', url: 'https://github.com/o/r/pull/1', additions: 20, changedFiles: 1, reviewDecision: '', isDraft: false, files: [{ path: 'a.ts' }] },
    ]));
    const { runner } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => {
      if (p === 'pr list --state merged') return [p, deletedMerged];
      if (p === 'pr list --state open') return [p, deletedOpen];
      if (p === 'api repos/o/r/collaborators') return [p, fail('HTTP 403: Must have push access')];
      return [p, r];
    }));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.ownAuthors).toMatchObject({ source: 'merged-authors', logins: [] });
    expect(result.data.pullRequests.prs[0].category).not.toBe('own');
  });

  it('rejects malformed JSON from gh instead of guessing', () => {
    const { runner } = fakeGh(fullRoutes().map(([p, r]): [string, GhExecResult] => (p === 'pr list --state open' ? [p, ok('not json')] : [p, r])));
    const result = collectRepoRecap({ cwd: '/tmp' }, runner);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/cannot parse gh pr list output/);
  });
});

describe('formatRepoRecapSummary', () => {
  it('prints counts and the source of own PRs in one short block', () => {
    const text = formatRepoRecapSummary({
      repo: { nameWithOwner: 'o/r', url: 'https://github.com/o/r' },
      pullRequests: classifyPrs([pr(1, 'alice', 1200, 4, ['a']), pr(2, 'bob', 20, 1, ['b'])], new Set(['bob'])),
      issues: [],
      releases: [],
      mergedPullRequests: [],
      ownAuthors: { source: 'collaborators', logins: ['bob'] },
      truncated: { openPullRequests: false, openIssues: false },
    });
    expect(text).toContain('o/r');
    expect(text).toContain('open PRs: 2 (own 1, reviewable 0, problematic 1)');
    expect(text).toContain('own PRs from: collaborators');
  });

  it('prints a count of a list that reached its gh limit with a plus sign', () => {
    const text = formatRepoRecapSummary({
      repo: { nameWithOwner: 'o/r', url: 'https://github.com/o/r' },
      pullRequests: classifyPrs([pr(1, 'alice', 20, 1, ['a']), pr(2, 'bob', 20, 1, ['b'])], new Set(['bob'])),
      issues: [],
      releases: [],
      mergedPullRequests: [],
      ownAuthors: { source: 'collaborators', logins: ['bob'] },
      truncated: { openPullRequests: true, openIssues: true },
    });
    expect(text).toContain('open PRs: 2+ (own 1, reviewable 1, problematic 0)');
    expect(text).toContain('open issues: 0+');
  });

  it('says that issues are turned off, instead of a count of zero', () => {
    const text = formatRepoRecapSummary({
      repo: { nameWithOwner: 'o/r', url: 'https://github.com/o/r' },
      pullRequests: classifyPrs([], new Set()),
      issues: [],
      releases: [],
      mergedPullRequests: [],
      ownAuthors: { source: 'collaborators', logins: [] },
      truncated: { openPullRequests: false, openIssues: false },
      issuesDisabled: true,
    });
    expect(text).toContain('open issues: issues are turned off for this repository');
    expect(text).not.toContain('open issues: 0');
  });

  it('groups PRs by a non-empty author only, so empty logins form no cluster', () => {
    const { prs, clusters } = classifyPrs([pr(1, '', 20, 1, ['a']), pr(2, '', 30, 1, ['b']), pr(3, '', 40, 1, ['c'])], new Set(['']));
    expect(clusters).toEqual([]);
    expect(prs.map((p) => p.category)).toEqual(['reviewable', 'reviewable', 'reviewable']);
  });
});

describe('repo-recap skill document', () => {
  const skill = readFileSync(new URL('../../../../skills/repo-recap/SKILL.md', import.meta.url), 'utf-8');

  it('is manual-only and declares the three language values', () => {
    expect(skill).toMatch(/^disable-model-invocation: true$/m);
    expect(skill).toMatch(/^argument-hint: .*--lang en\|fr\|pl/m);
  });

  it('tells the reader when a list is cut at the gh limit', () => {
    expect(skill).toContain('truncated');
  });

  it('runs the collector and never a write command against the tracker', () => {
    expect(skill).toContain('omc repo-recap collect --json');
    expect(skill).not.toMatch(/gh (pr|issue) (create|edit|close|comment|merge)/);
  });
});
