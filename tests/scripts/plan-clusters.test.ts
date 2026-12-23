// Tests for skills/plan-clusters/scripts/issues-snapshot.mjs. Each case runs the script as a child process with a fake
// `gh` first on PATH. The fake answers from a fixture file and records every call; there is no network and no account.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../skills/plan-clusters/scripts/issues-snapshot.mjs', import.meta.url));

// Fake gh: answers `api search/issues`, `issue view N` and `pr view N` from the fixture. The search applies the
// `is:issue` / `is:pr` and `-label:plan` terms of the query, returns two items per page, and reports
// `total_count` from the fixture when it is set (otherwise the number of matching items).
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURE, 'utf8'));
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const [cmd, sub] = args;
if (cmd === 'api') {
  if (fixture.search_raw !== undefined) {
    process.stdout.write(fixture.search_raw);
    process.exit(0);
  }
  const url = new URL(args[1], 'https://api.github.test/');
  const q = url.searchParams.get('q') ?? '';
  const page = Number(url.searchParams.get('page') ?? '1');
  const matches = fixture.items.filter((item) => {
    const isPr = Boolean(item.pull_request);
    if (q.includes('is:pr') && !isPr) return false;
    if (q.includes('is:issue') && isPr) return false;
    if (q.includes('-label:plan') && item.labels.some((label) => label.name === 'plan')) return false;
    return true;
  });
  const total = fixture.page_totals ? (fixture.page_totals[page - 1] ?? fixture.total_count ?? matches.length) : (fixture.total_count ?? matches.length);
  const items = matches.slice((page - 1) * 2, page * 2);
  process.stdout.write(JSON.stringify({ total_count: total, incomplete_results: fixture.incomplete_results === true, items }));
  process.exit(0);
}
if ((cmd === 'issue' || cmd === 'pr') && sub === 'view') {
  if (fixture.comment_errors?.[args[2]]) {
    process.stderr.write(fixture.comment_errors[args[2]]);
    process.exit(1);
  }
  if (fixture.comment_raw && Object.prototype.hasOwnProperty.call(fixture.comment_raw, args[2])) {
    process.stdout.write(fixture.comment_raw[args[2]]);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ comments: fixture.comments[args[2]] ?? [] }));
  process.exit(0);
}
if (cmd === 'repo' && sub === 'view') {
  if (fixture.repo_error) {
    process.stderr.write(fixture.repo_error + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(fixture.repo_payload ?? { nameWithOwner: fixture.repo ?? 'octo/demo' }));
  process.exit(0);
}
process.stderr.write('fake gh: unexpected call ' + JSON.stringify(args) + '\\n');
process.exit(2);
`;

const WRITE_VERBS = ['create', 'comment', 'close', 'edit'];

function issue(number: number, labels: string[] = []) {
  return {
    number,
    title: `Issue ${number}`,
    html_url: `https://github.test/octo/demo/issues/${number}`,
    state: 'open',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    body: `Body of ${number}`,
    labels: labels.map((name) => ({ name })),
    user: { login: 'reporter' },
  };
}

function comment(body: string) {
  return { author: { login: 'maintainer' }, createdAt: '2026-12-03T00:00:00Z', body };
}

interface Fixture {
  items: (ReturnType<typeof issue> & { pull_request?: object })[];
  total_count?: number;
  page_totals?: number[];
  incomplete_results?: boolean;
  comments: Record<string, ReturnType<typeof comment>[]>;
  repo?: string;
  repo_error?: string;
  repo_payload?: Record<string, unknown>;
  comment_errors?: Record<string, string>;
  search_raw?: string;
  comment_raw?: Record<string, string>;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], fixture: Fixture, options: { stateDir?: string; path?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-clusters-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  const cwd = join(dir, 'work');
  mkdirSync(bin);
  mkdirSync(cwd);
  const ghPath = join(bin, 'gh');
  writeFileSync(ghPath, FAKE_GH);
  chmodSync(ghPath, 0o755);
  const fixturePath = join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify(fixture));
  const logPath = join(dir, 'gh.log');
  writeFileSync(logPath, '');
  const stateDir = options.stateDir ?? join(dir, 'omc-state');
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: options.path ?? `${bin}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_GH_FIXTURE: fixturePath,
      FAKE_GH_LOG: logPath,
      OMC_STATE_DIR: stateDir,
      CLAUDE_PLUGIN_ROOT: '',
    },
  });
  const calls: string[][] = readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  // The directory is not a git repository, so the OMC state root is OMC_STATE_DIR/non-git.
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, cwd, stateRoot: join(stateDir, 'non-git'), calls };
}

function searchQueries(calls: string[][]): string[] {
  return calls
    .filter((c) => c[0] === 'api' && c[1].startsWith('search/issues'))
    .map((c) => new URL(c[1], 'https://api.github.test/').searchParams.get('q') ?? '');
}

describe('plan-clusters issues-snapshot: complete snapshot', () => {
  it('writes every open issue with its comments and queries the search API with -label:plan', () => {
    const fixture: Fixture = {
      items: [issue(1), issue(2, ['bug']), issue(3)],
      comments: {
        '1': [comment('first')],
        '2': [comment('second')],
        '3': [comment('third')],
      },
    };
    const r = run(['--repo', 'octo/demo'], fixture);

    expect(r.status, r.stderr).toBe(0);
    expect(searchQueries(r.calls).every((q) => q.includes('is:issue') && q.includes('-label:plan'))).toBe(true);
    const pageCalls = r.calls.filter((c) => c[0] === 'api').map((c) => new URL(c[1], 'https://api.github.test/').searchParams.get('page'));
    expect(pageCalls).toEqual(expect.arrayContaining(['1', '2']));

    const dateDirs = readdirSync(join(r.stateRoot, 'plan-clusters', 'octo', 'demo'));
    expect(dateDirs).toHaveLength(1);
    const data = JSON.parse(readFileSync(join(r.stateRoot, 'plan-clusters', 'octo', 'demo', dateDirs[0], 'issues.json'), 'utf8'));
    expect(data.items.map((item: { number: number }) => item.number)).toEqual([1, 2, 3]);
    for (const item of data.items) {
      expect(Array.isArray(item.comments)).toBe(true);
      expect(item.comments).toHaveLength(1);
    }
    expect(data.items[1].comments[0].body).toBe('second');
  });

  it('never calls a write verb (create, comment, close, edit)', () => {
    const r = run(['--repo', 'octo/demo'], { items: [issue(1)], comments: { '1': [] } });

    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.filter((c) => WRITE_VERBS.includes(c[1]))).toEqual([]);
  });
});

describe('plan-clusters issues-snapshot: repository discovery', () => {
  it('discovers the current repository with gh repo view when --repo is omitted', () => {
    const fixture: Fixture = {
      repo: 'octo/discovered',
      items: [issue(1)],
      comments: { '1': [] },
    };
    const r = run([], fixture);

    expect(r.status, r.stderr).toBe(0);
    expect(r.calls[0]).toEqual(['repo', 'view', '--json', 'nameWithOwner']);
    expect(searchQueries(r.calls).every((q) => q.startsWith('repo:octo/discovered '))).toBe(true);
    const dateDirs = readdirSync(join(r.stateRoot, 'plan-clusters', 'octo', 'discovered'));
    expect(dateDirs).toHaveLength(1);
    const data = JSON.parse(readFileSync(join(r.stateRoot, 'plan-clusters', 'octo', 'discovered', dateDirs[0], 'issues.json'), 'utf8'));
    expect(data).toMatchObject({ repo: 'octo/discovered' });
    expect(data.items.map((item: { number: number }) => item.number)).toEqual([1]);
  });

  it('exits 1 and writes no snapshot when repository discovery fails', () => {
    const fixture: Fixture = {
      repo_error: 'not a git repository',
      items: [],
      comments: {},
    };
    const r = run([], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('gh repo view failed');
    expect(r.calls).toEqual([['repo', 'view', '--json', 'nameWithOwner']]);
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: malformed repository discovery metadata', () => {
  it.each([
    { name: 'empty discovery metadata', payload: {}, diagnostic: 'repository name is not OWNER/NAME: undefined' },
    { name: 'a dot-dot discovery segment', payload: { nameWithOwner: 'owner/..' }, diagnostic: 'repository name is not OWNER/NAME: owner/..' },
  ])('rejects $name without downstream calls or writing state', ({ payload, diagnostic }) => {
    const failing: Fixture = { items: [issue(1)], comments: {}, repo_payload: payload };
    const shared = mkdtempSync(join(tmpdir(), 'plan-clusters-state-'));
    dirs.push(shared);
    const successful = run(['--repo', 'octo/demo'], { items: [issue(2)], comments: { '2': [] } }, { stateDir: shared });
    expect(successful.status, successful.stderr).toBe(0);
    const root = join(shared, 'non-git', 'plan-clusters', 'octo', 'demo');
    const beforeFiles = readdirSync(root);
    const snapshotPath = join(root, beforeFiles[0], 'issues.json');
    const before = readFileSync(snapshotPath, 'utf8');

    const failed = run([], failing, { stateDir: shared });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(diagnostic);
    expect(failed.stdout).toBe('');
    expect(failed.calls).toEqual([['repo', 'view', '--json', 'nameWithOwner']]);
    expect(readdirSync(root)).toEqual(beforeFiles);
    expect(readFileSync(snapshotPath, 'utf8')).toBe(before);

    const fresh = run([], failing);
    expect(fresh.status).toBe(1);
    expect(fresh.stderr).toContain(diagnostic);
    expect(fresh.stdout).toBe('');
    expect(fresh.calls).toEqual([['repo', 'view', '--json', 'nameWithOwner']]);
    expect(existsSync(join(fresh.stateRoot, 'plan-clusters'))).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: incomplete snapshot', () => {
  it('exits 1 with incomplete: X of Y and writes no file when fewer items arrive than total_count', () => {
    const fixture: Fixture = {
      items: [issue(1), issue(2)],
      total_count: 3,
      comments: {},
    };
    const r = run(['--repo', 'octo/demo'], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete: 2 of 3');
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: changing totals', () => {
  it('exits 1 without writing when total_count shrinks between pages and leaves excess collected items', () => {
    const fixture: Fixture = {
      items: [issue(1), issue(2)],
      total_count: 3,
      page_totals: [3, 1],
      comments: {},
    };
    const r = run(['--repo', 'octo/demo'], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete: total_count changed during pagination');
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: search reported incomplete', () => {
  it('exits 1 and writes no file when the search sets incomplete_results, even if every item arrived', () => {
    const fixture: Fixture = {
      items: [issue(1), issue(2)],
      total_count: 2,
      incomplete_results: true,
      comments: {},
    };
    const r = run(['--repo', 'octo/demo'], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete_results');
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: search cap', () => {
  it('stops paging at the 1000-result cap, so the documented incomplete message is what the user sees', () => {
    const fixture: Fixture = {
      items: Array.from({ length: 25 }, (_, i) => issue(i + 1)),
      total_count: 1200,
      comments: {},
    };
    const r = run(['--repo', 'octo/demo'], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete: 20 of 1200');
    expect(searchQueries(r.calls)).toHaveLength(10);
  });
});

describe('plan-clusters issues-snapshot: --check-end-state', () => {
  it.each([
    { name: 'empty backlog', items: [] },
    { name: 'only plan masters', items: [issue(1, ['plan']), issue(2, ['plan'])] },
  ])('exits 0 with the clean message for an $name and writes no snapshot', ({ items }) => {
    const fixture: Fixture = { items, comments: {} };
    const r = run(['--repo', 'octo/demo', '--check-end-state'], fixture);

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('no open issues without the plan label\n');
    expect(r.calls.some((c) => (c[0] === 'issue' || c[0] === 'pr') && c[1] === 'view')).toBe(false);
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });

  it('exits 1 and lists the open issues without the plan label', () => {
    const fixture: Fixture = {
      items: [issue(1, ['plan']), issue(2, ['plan']), issue(5)],
      comments: {},
    };
    const r = run(['--repo', 'octo/demo', '--check-end-state'], fixture);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('#5');
    expect(r.stdout).not.toContain('#1');
    expect(r.stdout).not.toContain('#2');
    expect(r.calls.some((c) => c[0] === 'issue' && c[1] === 'view')).toBe(false);
  });
});

describe('plan-clusters issues-snapshot: the repository without --repo', () => {
  it('asks gh for the repository and checks the end state of it', () => {
    const fixture: Fixture = {
      items: [issue(5)],
      comments: {},
    };
    const r = run(['--check-end-state'], fixture);

    expect(r.status).toBe(1);
    expect(r.calls.some((c) => c[0] === 'repo' && c[1] === 'view')).toBe(true);
    expect(r.stdout).toContain('#5');
  });
});

describe('plan-clusters issues-snapshot: --check-end-state success and incomplete', () => {
  it('exits 0 and says so when every open item carries the plan label', () => {
    const fixture: Fixture = {
      items: [issue(1, ['plan']), issue(2, ['plan'])],
      comments: {},
    };
    const r = run(['--repo', 'octo/demo', '--check-end-state'], fixture);

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('no open issues without the plan label');
  });

  it('exits 1 with incomplete when the search counts more open items than it lists', () => {
    const fixture: Fixture = {
      items: [issue(5)],
      total_count: 3,
      comments: {},
    };
    const r = run(['--repo', 'octo/demo', '--check-end-state'], fixture);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete:');
    expect(r.stdout).not.toContain('no open issues');
  });
});

describe('plan-clusters issues-snapshot: --prs', () => {
  it('snapshots open pull requests with pr view and writes prs.json', () => {
    const fixture: Fixture = {
      items: [{ ...issue(7), pull_request: {} }, issue(8)],
      comments: { '7': [comment('pr discussion')] },
    };
    const r = run(['--repo', 'octo/demo', '--prs'], fixture);

    expect(r.status, r.stderr).toBe(0);
    expect(searchQueries(r.calls).every((q) => q.includes('is:pr'))).toBe(true);
    expect(r.calls.some((c) => c[0] === 'pr' && c[1] === 'view' && c[2] === '7')).toBe(true);
    const dateDirs = readdirSync(join(r.stateRoot, 'plan-clusters', 'octo', 'demo'));
    const data = JSON.parse(readFileSync(join(r.stateRoot, 'plan-clusters', 'octo', 'demo', dateDirs[0], 'prs.json'), 'utf8'));
    expect(data.items.map((item: { number: number }) => item.number)).toEqual([7]);
  });
});

describe('plan-clusters issues-snapshot: malformed gh JSON', () => {
  it.each([
    {
      name: 'search',
      failing: { items: [issue(1)], comments: {}, search_raw: '{broken' } as Fixture,
    },
    {
      name: 'comment',
      failing: { items: [issue(1)], comments: { '1': [] }, comment_raw: { '1': '{broken' } } as Fixture,
    },
  ])('exits 1 with the non-JSON diagnostic and writes no snapshot for malformed $name output', ({ failing }) => {
    const r = run(['--repo', 'octo/demo'], failing);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('returned non-JSON output');
    expect(r.stdout).toBe('');
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });

  it.each([
    {
      name: 'search',
      failing: { items: [issue(1)], comments: {}, search_raw: '{broken' } as Fixture,
    },
    {
      name: 'comment',
      failing: { items: [issue(1)], comments: { '1': [] }, comment_raw: { '1': '{broken' } } as Fixture,
    },
  ])('does not overwrite an existing snapshot when $name output is malformed', ({ failing }) => {
    const shared = mkdtempSync(join(tmpdir(), 'plan-clusters-state-'));
    dirs.push(shared);
    const successful = run(['--repo', 'octo/demo'], { items: [issue(2)], comments: { '2': [] } }, { stateDir: shared });
    expect(successful.status, successful.stderr).toBe(0);
    const root = join(shared, 'non-git', 'plan-clusters', 'octo', 'demo');
    const beforeFiles = readdirSync(root);
    const snapshotPath = join(root, beforeFiles[0], 'issues.json');
    const before = readFileSync(snapshotPath, 'utf8');

    const failed = run(['--repo', 'octo/demo'], failing, { stateDir: shared });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('returned non-JSON output');
    expect(failed.stdout).toBe('');
    expect(readdirSync(root)).toEqual(beforeFiles);
    expect(readFileSync(snapshotPath, 'utf8')).toBe(before);
  });
});

describe('plan-clusters issues-snapshot: comment fetch failures', () => {
  it('exits 1 and neither writes nor overwrites a snapshot when a later comment lookup fails', () => {
    const shared = mkdtempSync(join(tmpdir(), 'plan-clusters-state-'));
    dirs.push(shared);
    const failing: Fixture = {
      items: [issue(1), issue(2)],
      comments: { '1': [], '2': [] },
      comment_errors: { '2': 'gh: HTTP 500' },
    };

    const first = run(['--repo', 'octo/demo'], failing, { stateDir: shared });
    expect(first.status).toBe(1);
    expect(first.stderr).toContain('gh issue view failed');
    expect(first.stderr).toContain('HTTP 500');
    expect(existsSync(join(shared, 'non-git', 'plan-clusters'))).toBe(false);

    const successful = run(['--repo', 'octo/demo'], { items: [issue(1)], comments: { '1': [] } }, { stateDir: shared });
    expect(successful.status, successful.stderr).toBe(0);
    const root = join(shared, 'non-git', 'plan-clusters', 'octo', 'demo');
    const dateDirs = readdirSync(root);
    const snapshotPath = join(root, dateDirs[0], 'issues.json');
    const before = readFileSync(snapshotPath, 'utf8');

    const failedLater = run(['--repo', 'octo/demo'], failing, { stateDir: shared });
    expect(failedLater.status).toBe(1);
    expect(failedLater.stderr).toContain('HTTP 500');
    expect(readFileSync(snapshotPath, 'utf8')).toBe(before);
  });
});

describe('plan-clusters issues-snapshot: repository namespacing', () => {
  it('writes two repositories sharing a state root on the same date into separate snapshot paths', () => {
    const shared = mkdtempSync(join(tmpdir(), 'plan-clusters-state-'));
    dirs.push(shared);
    const first = run(['--repo', 'octo/demo'], { items: [issue(1)], comments: { '1': [] } }, { stateDir: shared });
    expect(first.status, first.stderr).toBe(0);
    const second = run(['--repo', 'octo/other'], { items: [issue(2)], comments: { '2': [] } }, { stateDir: shared });
    expect(second.status, second.stderr).toBe(0);

    const root = join(shared, 'non-git', 'plan-clusters');
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((p) => p.endsWith('issues.json'));
    expect(files).toHaveLength(2);
    const demoDates = readdirSync(join(root, 'octo', 'demo'));
    const demo = JSON.parse(readFileSync(join(root, 'octo', 'demo', demoDates[0], 'issues.json'), 'utf8'));
    expect(demo).toMatchObject({ repo: 'octo/demo' });
    expect(demo.items.map((item: { number: number }) => item.number)).toEqual([1]);
    const otherDates = readdirSync(join(root, 'octo', 'other'));
    const other = JSON.parse(readFileSync(join(root, 'octo', 'other', otherDates[0], 'issues.json'), 'utf8'));
    expect(other).toMatchObject({ repo: 'octo/other' });
    expect(other.items.map((item: { number: number }) => item.number)).toEqual([2]);
  });
});

describe('plan-clusters issues-snapshot: multirepo-paths gate', () => {
  it('finds no raw .omc construction in the script', () => {
    const gate = fileURLToPath(new URL('../../scripts/ci/check-multirepo-paths.mjs', import.meta.url));
    const dir = fileURLToPath(new URL('../../skills/plan-clusters/scripts', import.meta.url));
    const r = spawnSync(process.execPath, [gate, '--root', dir], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});

describe('plan-clusters issues-snapshot: command line', () => {
  it('fails closed when gh is not on PATH without writing or overwriting a snapshot', () => {
    const shared = mkdtempSync(join(tmpdir(), 'plan-clusters-state-'));
    dirs.push(shared);
    const emptyBin = mkdtempSync(join(tmpdir(), 'plan-clusters-nogh-'));
    dirs.push(emptyBin);
    const successful = run(['--repo', 'octo/demo'], { items: [issue(2)], comments: { '2': [] } }, { stateDir: shared });
    expect(successful.status, successful.stderr).toBe(0);
    const root = join(shared, 'non-git', 'plan-clusters', 'octo', 'demo');
    const beforeFiles = readdirSync(root);
    const snapshotPath = join(root, beforeFiles[0], 'issues.json');
    const before = readFileSync(snapshotPath, 'utf8');

    const failed = run(['--repo', 'octo/demo'], { items: [issue(1)], comments: { '1': [] } }, { stateDir: shared, path: emptyBin });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('gh is not on PATH');
    expect(failed.stderr).toContain('install the GitHub CLI');
    expect(failed.stdout).toBe('');
    expect(readdirSync(root)).toEqual(beforeFiles);
    expect(readFileSync(snapshotPath, 'utf8')).toBe(before);

    const fresh = run(['--repo', 'octo/demo'], { items: [issue(1)], comments: { '1': [] } }, { path: emptyBin });
    expect(fresh.status).toBe(1);
    expect(fresh.stderr).toContain('install the GitHub CLI');
    expect(fresh.stdout).toBe('');
    expect(existsSync(join(fresh.stateRoot, 'plan-clusters'))).toBe(false);
  });

  it('refuses an unknown option before calling gh', () => {
    const r = run(['--bogus'], { items: [], comments: {} });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown option --bogus');
    expect(r.calls).toEqual([]);
  });

  it.each(['not-a-repo', 'owner/repo/extra', './repo', '../repo', 'owner/.', 'owner/..'])('refuses invalid --repo %s before calling gh or writing state', (repo) => {
    const r = run(['--repo', repo], { items: [], comments: {} });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--repo must be OWNER/NAME');
    expect(r.stdout).toBe('');
    expect(r.calls).toEqual([]);
    expect(existsSync(join(r.stateRoot, 'plan-clusters'))).toBe(false);
  });
});
