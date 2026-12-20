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
        { user: { login: 'alice' }, updated_at: '2026-12-18T09:00:00Z' },
        { user: { login: 'bob' }, updated_at: '2026-11-01T00:00:00Z' },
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
        { user: { login: 'carol' }, updated_at: '2026-12-18T08:00:00Z' },
        { user: { login: 'carol' }, updated_at: '2026-12-18T08:30:00Z', pull_request: { url: 'x' } },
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

  it('fails the whole collection when a gh call fails, so no partial report is produced', () => {
    const routes = { 'repos/acme/api/commits': '[]', 'repos/acme/api/pulls': '[]' };
    expect(() => collectGithub({ orgs: [], repos: ['acme/api'] }, window, fakeGh(routes, []))).toThrow(/gh api failed.*404/);
  });
});
