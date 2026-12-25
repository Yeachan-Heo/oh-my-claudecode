import { describe, expect, it } from 'vitest';
import type { IntakeExecResult, IntakeRunner } from '../../cli/commands/intake.js';
import { collectGithub, parseJsonPages, reportWindow } from '../collect-github.js';

const NOW = new Date('2026-12-19T00:00:00.000Z');

function ok(stdout: string): IntakeExecResult {
  return { status: 0, stdout, stderr: '' };
}

/**
 * Fake `gh`: `repo list <org>` and `api <endpoint>` answer from routes keyed by
 * the endpoint path (without query). Unknown routes fail like a real 404.
 */
function fakeGh(routes: Record<string, string>, calls: string[][]): IntakeRunner {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== 'gh') throw new Error(`unexpected command: ${cmd}`);
    if (args[0] === 'repo' && args[1] === 'list') {
      return ok(routes[`repo list ${args[2]}`] ?? '[]');
    }
    if (args[0] === 'api') {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const path = endpoint.split('?')[0];
      if (!(path in routes)) return { status: 1, stdout: '', stderr: `HTTP 404: ${endpoint}` };
      return ok(routes[path]);
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

/** Like fakeGh, but the listed endpoint paths fail with the given gh stderr. */
function fakeGhWithFailures(routes: Record<string, string>, failures: Record<string, string>): IntakeRunner {
  return (cmd, args) => {
    if (cmd !== 'gh') throw new Error(`unexpected command: ${cmd}`);
    if (args[0] === 'repo' && args[1] === 'list') return ok(routes[`repo list ${args[2]}`] ?? '[]');
    const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
    const path = endpoint.split('?')[0];
    if (path in failures) return { status: 1, stdout: '', stderr: failures[path] };
    if (!(path in routes)) return { status: 1, stdout: '', stderr: `HTTP 404: ${endpoint}` };
    return ok(routes[path]);
  };
}

const COMMIT = (login: string | null, date: string) => ({
  author: login === null ? null : { login },
  commit: { author: { name: 'Name', date } },
});

describe('reportWindow', () => {
  it('ends at the generation time and starts one period earlier', () => {
    expect(reportWindow('day', NOW)).toEqual({
      period: 'day',
      start: '2026-12-18T00:00:00.000Z',
      end: '2026-12-19T00:00:00.000Z',
    });
    expect(reportWindow('week', NOW).start).toBe('2026-12-12T00:00:00.000Z');
    expect(reportWindow('month', NOW).start).toBe('2026-11-19T00:00:00.000Z');
  });
});

describe('parseJsonPages', () => {
  it('reads concatenated page arrays and ignores brackets inside strings', () => {
    const text = '[{"message":"fix ][ parser"}]\n[{"message":"second"}]\n';
    expect(parseJsonPages(text)).toEqual([{ message: 'fix ][ parser' }, { message: 'second' }]);
  });

  it('returns an empty list for empty output', () => {
    expect(parseJsonPages('')).toEqual([]);
  });
});

describe('collectGithub', () => {
  const window = reportWindow('day', NOW);

  it('lists org repos with the 200 limit and pages commits, pulls and issues at 100 per page', () => {
    const calls: string[][] = [];
    const routes = {
      'repo list acme': '[{"name":"api"}]',
      'repos/acme/api/commits': `${JSON.stringify([COMMIT('alice', '2026-12-18T10:00:00Z')])}\n${JSON.stringify([COMMIT('bob', '2026-12-18T11:00:00Z')])}`,
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': '[]',
    };
    collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGh(routes, calls));

    expect(calls[0]).toEqual(['gh', 'repo', 'list', 'acme', '--json', 'name', '--limit', '200']);
    const commitsCall = calls.find((c) => c.some((a) => a.includes('repos/acme/api/commits')))!;
    expect(commitsCall).toContain('--paginate');
    expect(commitsCall.join(' ')).toContain('per_page=100');
    expect(commitsCall.join(' ')).toContain('since=2026-12-18T00:00:00.000Z');
  });

  it('counts 3 commits of two people and 1 PR in the window and drops out-of-window items', () => {
    const routes = {
      'repo list acme': '[{"name":"api"}]',
      'repos/acme/api/commits': `${JSON.stringify([COMMIT('alice', '2026-12-18T10:00:00Z'), COMMIT('alice', '2026-12-18T12:00:00Z')])}\n${JSON.stringify([COMMIT('bob', '2026-12-18T11:00:00Z'), COMMIT('bob', '2026-11-01T00:00:00Z')])}`,
      'repos/acme/api/pulls': JSON.stringify([
        { user: { login: 'alice' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z' },
        { user: { login: 'bob' }, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' },
      ]),
      'repos/acme/api/issues': '[]',
    };
    const { events, warnings } = collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGh(routes, []));

    const commits = events.filter((e) => e.kind === 'commit');
    expect(commits.map((e) => e.person).sort()).toEqual(['alice', 'alice', 'bob']);
    expect(events.filter((e) => e.kind === 'pr')).toEqual([
      { source: 'github', kind: 'pr', repo: 'acme/api', person: 'alice', at: '2026-12-18T09:00:00Z' },
    ]);
    expect(events.every((e) => e.repo === 'acme/api')).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('keeps issues only, dropping pull requests that the issues endpoint returns', () => {
    const routes = {
      'repos/acme/api/commits': '[]',
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': JSON.stringify([
        { user: { login: 'carol' }, created_at: '2026-12-18T08:00:00Z', updated_at: '2026-12-18T08:00:00Z' },
        { user: { login: 'carol' }, created_at: '2026-12-18T08:30:00Z', updated_at: '2026-12-18T08:30:00Z', pull_request: { url: 'x' } },
      ]),
    };
    const { events } = collectGithub({ orgs: [], repos: ['acme/api'] }, window, fakeGh(routes, []));
    expect(events).toEqual([{ source: 'github', kind: 'issue', repo: 'acme/api', person: 'carol', at: '2026-12-18T08:00:00Z' }]);
  });

  it('warns when the org has 200 repositories, because more may exist', () => {
    const many = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `r${i}` })));
    const routes: Record<string, string> = { 'repo list acme': many };
    for (let i = 0; i < 200; i++) {
      routes[`repos/acme/r${i}/commits`] = '[]';
      routes[`repos/acme/r${i}/pulls`] = '[]';
      routes[`repos/acme/r${i}/issues`] = '[]';
    }
    const { warnings } = collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGh(routes, []));
    expect(warnings).toEqual(['org acme has 200 or more repositories; only the first 200 were counted']);
  });

  it('skips the commits and issues that an org repository refuses, and warns with the status', () => {
    const routes = {
      'repo list acme': '[{"name":"empty"},{"name":"api"}]',
      'repos/acme/empty/pulls': '[]',
      'repos/acme/api/commits': JSON.stringify([COMMIT('alice', '2026-12-18T10:00:00Z')]),
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': '[]',
    };
    const failures: Record<string, string> = {
      'repos/acme/empty/commits': 'gh: Git Repository is empty. (HTTP 409)',
      'repos/acme/empty/issues': 'gh: Issues are disabled for this repository. (HTTP 410)',
    };
    const { events, warnings } = collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGhWithFailures(routes, failures));

    expect(events.map((e) => e.repo)).toEqual(['acme/api']);
    expect(warnings.join('\n')).toContain('acme/empty');
    expect(warnings.join('\n')).toContain('HTTP 409');
    expect(warnings.join('\n')).toContain('HTTP 410');
  });

  it.each([
    ['a legal block (451)', 'gh: Repository access blocked (HTTP 451)'],
    ['an access block that is not a rate limit (403)', 'gh: Resource not accessible by integration (HTTP 403)'],
  ])('skips the org repository endpoint that answers with %s, and warns', (_label, stderr) => {
    const routes = {
      'repo list acme': '[{"name":"blocked"},{"name":"api"}]',
      'repos/acme/blocked/pulls': '[]',
      'repos/acme/blocked/issues': '[]',
      'repos/acme/api/commits': JSON.stringify([COMMIT('alice', '2026-12-18T10:00:00Z')]),
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': '[]',
    };
    const { events, warnings } = collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGhWithFailures(routes, { 'repos/acme/blocked/commits': stderr }));

    expect(events.map((e) => e.repo)).toEqual(['acme/api']);
    expect(warnings).toEqual([`acme/blocked commits skipped: ${stderr}`]);
  });

  it.each([
    ['a server error (502)', 'gh: Server Error (HTTP 502)', 'HTTP 502'],
    ['an auth failure (401)', 'gh: Bad credentials (HTTP 401)', 'HTTP 401'],
    ['a rate limit (429)', 'gh: Too Many Requests (HTTP 429)', 'HTTP 429'],
    ['a rate limit on a 403', 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', 'rate limit'],
    ['a timeout with no HTTP status', 'dial tcp: i/o timeout', 'i/o timeout'],
  ])('fails the whole collection when an org repository answers with %s, so the report is not short', (_label, stderr, expected) => {
    const routes = {
      'repo list acme': '[{"name":"api"}]',
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': '[]',
    };
    expect(() => collectGithub({ orgs: ['acme'], repos: [] }, window, fakeGhWithFailures(routes, { 'repos/acme/api/commits': stderr }))).toThrow(expected);
  });

  it('pages pull requests by hand, stops at the first full page whose oldest item is before the window, and does not use --paginate', () => {
    const recent = Array.from({ length: 100 }, () => ({ user: { login: 'alice' }, created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-18T10:00:00Z' }));
    const old = Array.from({ length: 100 }, () => ({ user: { login: 'bob' }, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' }));
    const pullCalls: string[][] = [];
    const runner: IntakeRunner = (cmd, args) => {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint.startsWith('repos/acme/api/pulls')) {
        pullCalls.push(args);
        const page = new URLSearchParams(endpoint.split('?')[1]).get('page');
        // Page 3 is empty: without the early stop the reader asks for it, and the page list below fails instead of hanging.
        return ok(JSON.stringify(page === '1' ? recent : page === '2' ? old : []));
      }
      return ok('[]');
    };
    const { events } = collectGithub({ orgs: [], repos: ['acme/api'] }, window, runner);

    expect(pullCalls.flat()).not.toContain('--paginate');
    expect(pullCalls.map((args) => new URLSearchParams(args.find((arg) => arg.startsWith('repos/'))!.split('?')[1]).get('page'))).toEqual(['1', '2']);
    expect(events.filter((e) => e.kind === 'pr')).toHaveLength(100);
  });

  it('skips bot accounts and counts a pull request or issue by when it was opened', () => {
    const routes = {
      'repos/acme/api/commits': JSON.stringify([
        { author: { login: 'renovate[bot]', type: 'Bot' }, commit: { author: { name: 'r', date: '2026-12-18T10:00:00Z' }, committer: { name: 'r', date: '2026-12-18T10:00:00Z' } } },
      ]),
      'repos/acme/api/pulls': JSON.stringify([
        { user: { login: 'dependabot[bot]', type: 'Bot' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z' },
        { user: { login: 'alice', type: 'User' }, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-12-18T09:00:00Z' },
        { user: { login: 'carol', type: 'User' }, created_at: '2026-12-18T08:00:00Z', updated_at: '2026-12-18T08:00:00Z' },
      ]),
      'repos/acme/api/issues': JSON.stringify([
        { user: { login: 'dave', type: 'User' }, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-12-18T07:00:00Z' },
      ]),
    };
    const { events } = collectGithub({ orgs: [], repos: ['acme/api'] }, window, fakeGh(routes, []));

    expect(events.filter((e) => e.kind === 'commit')).toEqual([]);
    expect(events.filter((e) => e.kind === 'pr').map((e) => e.person)).toEqual(['carol']);
    expect(events.filter((e) => e.kind === 'issue')).toEqual([]);
  });

  it('counts a commit by its commit date, the field the since and until filters use', () => {
    const routes = {
      'repos/acme/api/commits': JSON.stringify([
        { author: { login: 'erin', type: 'User' }, commit: { author: { name: 'E', date: '2026-11-01T00:00:00Z' }, committer: { name: 'E', date: '2026-12-18T10:00:00Z' } } },
      ]),
      'repos/acme/api/pulls': '[]',
      'repos/acme/api/issues': '[]',
    };
    const { events } = collectGithub({ orgs: [], repos: ['acme/api'] }, window, fakeGh(routes, []));

    expect(events).toEqual([{ source: 'github', kind: 'commit', repo: 'acme/api', person: 'erin', at: '2026-12-18T10:00:00Z' }]);
  });

  it('fails the whole collection when a gh call fails, so no partial report is produced', () => {
    const routes = { 'repos/acme/api/commits': '[]', 'repos/acme/api/pulls': '[]' };
    expect(() => collectGithub({ orgs: [], repos: ['acme/api'] }, window, fakeGh(routes, []))).toThrow(/gh api failed.*404/);
  });
});

describe('reportWindow for a month', () => {
  const DAY = 24 * 3600_000;
  it('covers the calendar month before the generation time, whatever its length', () => {
    const window = reportWindow('month', new Date(2026, 7, 1, 8));
    expect(window.start).toBe(new Date(2026, 6, 1, 8).toISOString());
    expect(Date.parse(window.end) - Date.parse(window.start)).toBe(31 * DAY);
    const february = reportWindow('month', new Date(2026, 2, 1, 8));
    expect(Date.parse(february.end) - Date.parse(february.start)).toBe(28 * DAY);
  });

  it('clamps the day to the last day of a shorter month', () => {
    expect(reportWindow('month', new Date(2026, 2, 31, 8)).start).toBe(new Date(2026, 1, 28, 8).toISOString());
  });

  it('keeps a week at seven days', () => {
    const window = reportWindow('week', new Date(2026, 2, 1, 8));
    expect(Date.parse(window.end) - Date.parse(window.start)).toBe(7 * DAY);
  });
});
