import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { routeBoundary } from '../../../connectors/routes.js';
import { repliesSince } from '../../../connectors/github.js';
import {
  brief,
  connectorsCommand,
  githubPublicProbe,
  githubReplyMonitor,
  installCheck,
  publishGate,
  sourceMap,
} from '../connectors.js';

// Fake `agent-reach` and `gh` binaries on the front of PATH. Each records its argv in
// argv.log so a test can prove that only read-only calls were made.
let root: string;
let bin: string;
let state: string;
let env: NodeJS.ProcessEnv;
let today: string;

const DOCTOR_JSON = {
  schema_version: '1',
  ok: true,
  action: 'doctor',
  result: {
    version: '0.0.0-test',
    channels: [
      { channel: 'github', level: 'default', status: 'ready', problems: [] },
      { channel: 'x', level: 'optional', status: 'needs_login', problems: ['needs login for: search'], hint: 'agent-reach login x' },
    ],
    tools: [],
  },
  error: null,
};

const REPOS_JSON = {
  items: [
    { full_name: 'a/one', html_url: 'https://github.com/a/one', stargazers_count: 1200, description: 'big', private: false, visibility: 'public' },
    { full_name: 'a/two', html_url: 'https://github.com/a/two', stargazers_count: 120, description: 'mid', private: false, visibility: 'public' },
    { full_name: 'a/three', html_url: 'https://github.com/a/three', stargazers_count: 12, description: 'small', private: false, visibility: 'public' },
    { full_name: 'a/four', html_url: 'https://github.com/a/four', stargazers_count: 3, description: 'tiny', private: false, visibility: 'public' },
  ],
};

const ISSUE_JSON = {
  number: 1,
  title: 'Issue title',
  state: 'open',
  comments: 2,
  updated_at: '2026-12-03T00:00:00Z',
  html_url: 'https://github.com/o/r/issues/1',
  body: 'SECRET BODY TEXT',
  user: { login: 'author' },
};

const COMMENTS_JSON = [
  { id: 11, html_url: 'https://github.com/o/r/issues/1#issuecomment-11', created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', user: { login: 'a' }, body: 'PRIVATE COMMENT TEXT' },
  { id: 12, html_url: 'https://github.com/o/r/issues/1#issuecomment-12', created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', user: { login: 'b' }, body: 'PRIVATE COMMENT TEXT' },
];

// A pull request's reviews and review comments. Review comment 21 appears twice (dedupe). Review 34 is pending, so it has no
// submitted_at and must be left out.
const REVIEWS_JSON = [
  { id: 31, html_url: 'https://github.com/o/r/pull/1#pullrequestreview-31', submitted_at: '2026-12-02T06:00:00Z', user: { login: 'c' }, body: 'PRIVATE REVIEW TEXT', state: 'COMMENTED' },
  { id: 34, html_url: 'https://github.com/o/r/pull/1#pullrequestreview-34', submitted_at: null, user: { login: 'e' }, body: 'PENDING REVIEW TEXT', state: 'PENDING' },
];

const REVIEW_COMMENTS_JSON = [
  { id: 21, html_url: 'https://github.com/o/r/pull/1#discussion_r21', created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z', user: { login: 'd' }, body: 'PRIVATE REVIEW COMMENT' },
  { id: 21, html_url: 'https://github.com/o/r/pull/1#discussion_r21', created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z', user: { login: 'd' }, body: 'PRIVATE REVIEW COMMENT' },
  { id: 22, html_url: 'https://github.com/o/r/pull/1#discussion_r22', created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z', user: { login: 'd' }, body: 'PRIVATE REVIEW COMMENT' },
];

function fakeBinary(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function writeFixture(name: string, value: unknown): string {
  const path = join(root, `${name}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function installFakes(): void {
  const doctor = writeFixture('doctor', DOCTOR_JSON);
  const repos = writeFixture('repos', REPOS_JSON);
  const issue = writeFixture('issue', ISSUE_JSON);
  const repoMeta = writeFixture('repo-meta', { full_name: 'o/r', private: false });
  const comments = writeFixture('comments', COMMENTS_JSON);
  const reviews = writeFixture('reviews', REVIEWS_JSON);
  const reviewComments = writeFixture('review-comments', REVIEW_COMMENTS_JSON);
  const log = join(root, 'argv.log');
  fakeBinary('agent-reach', `echo "$*" >> "${log}"\ncat "${doctor}"`);
  fakeBinary(
    'gh',
    [
      `echo "$*" >> "${log}"`,
      'case "$*" in',
      '  *"-X GET"*) ;;',
      '  *) echo "method is not GET: $*" >&2; exit 1 ;;',
      'esac',
      // A list call with page=N serves <name>-page-N.json when the test wrote that page, and the default fixture otherwise.
      `page=$(printf '%s' "$*" | sed -n 's/.*page=\\([0-9]*\\).*/\\1/p')`,
      `pick() { if [ -f "${root}/$1-page-$page.json" ]; then cat "${root}/$1-page-$page.json"; else cat "$2"; fi; }`,
      'case "$*" in',
      `  *search/repositories*) cat "${repos}" ;;`,
      `  *"pulls/1/comments"*) pick review-comments "${reviewComments}" ;;`,
      `  *"pulls/1/reviews"*) pick reviews "${reviews}" ;;`,
      `  *"/comments"*) pick comments "${comments}" ;;`,
      `  *"/issues/1"*) cat "${issue}" ;;`,
      `  *"repos/o/r"*) cat "${repoMeta}" ;;`,
      '  *) echo "unexpected gh call: $*" >&2; exit 1 ;;',
      'esac',
    ].join('\n'),
  );
}

/** The page `page` of a list the fake gh serves: name is comments, review-comments or reviews. */
function writePage(name: string, page: number, items: unknown[]): void {
  writeFileSync(join(root, `${name}-page-${page}.json`), JSON.stringify(items));
}

function issueComment(id: number, at: string): Record<string, unknown> {
  return { id, html_url: `https://github.com/o/r/issues/1#issuecomment-${id}`, created_at: at, updated_at: at, user: { login: 'x' }, body: 'PRIVATE COMMENT TEXT' };
}

/** The ISO time `seconds` after 2026-12-02T00:00:00Z. */
function secondAt(seconds: number): string {
  return new Date(Date.parse('2026-12-02T00:00:00Z') + seconds * 1000).toISOString();
}

function argvLog(): string {
  const path = join(root, 'argv.log');
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** Every gh call in the log is a GET to github.com: each line starts with `api --hostname github.com -X GET `. The fake gh also fails any call without the GET. */
function expectGetOnly(): void {
  const calls = argvLog().trim().split('\n').filter((line) => line.startsWith('api'));
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) expect(call).toMatch(/^api --hostname github\.com -X GET /);
}

/** The connectors directory: OMC_STATE_DIR holds one directory per project, so the path comes from getOmcRoot. */
function connectorsDir(): string {
  return join(getOmcRoot(undefined, env), 'connectors');
}

function cardsPath(): string {
  return join(connectorsDir(), 'cards', `${today}.jsonl`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-connectors-')));
  bin = join(root, 'bin');
  state = join(root, 'state');
  mkdirSync(bin);
  today = new Date().toISOString().slice(0, 10);
  installFakes();
  env = { OMC_CONNECTORS: '1', OMC_STATE_DIR: state, PATH: `${bin}:${process.env.PATH ?? ''}` };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc connectors switch', () => {
  it('exits 2 with the switch name and writes nothing when OMC_CONNECTORS is unset', async () => {
    const result = await sourceMap({ query: 'agent loop', json: true, env: { ...env, OMC_CONNECTORS: undefined } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('OMC_CONNECTORS=1');
    expect(existsSync(state)).toBe(false);
    expect(argvLog()).toBe('');
  });

  it('every exported command exits 2 with the switch off and writes nothing', async () => {
    const off = { ...env, OMC_CONNECTORS: undefined };
    const url = 'https://github.com/o/r/issues/1';
    const draftPath = join(root, 'draft.json');
    writeFileSync(draftPath, JSON.stringify({ body: 'b', channel: 'github', account: 'a', sources: [url], stop_conditions: ['s'] }));
    const results = [
      await installCheck({ json: true, env: off }),
      await sourceMap({ query: 'agent loop', json: true, env: off }),
      await brief({ date: today, env: off }),
      await githubPublicProbe({ url, json: true, env: off }),
      await githubReplyMonitor({ issueUrl: url, since: '2026-12-01T00:00:00Z', json: true, env: off }),
      await publishGate({ draftPath, env: off }),
    ];
    for (const result of results) {
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('OMC_CONNECTORS=1');
    }
    expect(existsSync(state)).toBe(false);
    expect(argvLog()).toBe('');
  });
});

describe('omc connectors install-check', () => {
  it('reports github as logged_in_read and x as private_needs_review with a gate', async () => {
    const result = await installCheck({ json: true, env });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    const github = report.routes.find((route: { channel: string }) => route.channel === 'github');
    const x = report.routes.find((route: { channel: string }) => route.channel === 'x');
    expect(github).toEqual(expect.objectContaining({ boundary: 'logged_in_read', ready: true, gate: null }));
    expect(x).toEqual(expect.objectContaining({ boundary: 'private_needs_review', ready: false }));
    expect(x.gate).toEqual(expect.any(String));
    expect(argvLog()).toContain('doctor --json');
  });

  it('exits 2 with install instructions when agent-reach is not on PATH', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const result = await installCheck({ json: false, env: { ...env, PATH: empty } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('agent-reach');
    expect(result.stderr).toContain('doctor --json');
  });
});

describe('omc connectors install-check with a malformed agent-reach', () => {
  it('exits 1 with the doctor message when agent-reach prints null', async () => {
    fakeBinary('agent-reach', 'echo null');
    const result = await installCheck({ json: false, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('agent-reach doctor --json did not print a JSON object');
  });
});

describe('evidence card', () => {
  it('is rejected at exit 1 when operation is external_write, and nothing is written', async () => {
    mkdirSync(join(connectorsDir(), 'cards'), { recursive: true });
    const card = {
      channel: 'github',
      backend: 'gh CLI',
      query: 'q',
      title: 't',
      url: 'https://github.com/a/one',
      summary: 's',
      boundary: 'logged_in_read',
      operation: 'external_write',
      observed_at: '2026-12-18T00:00:00Z',
      confidence: 'source_metadata',
      maturity_score: 1,
      maturity_reason: 'r',
    };
    const path = join(connectorsDir(), 'cards', `${today}.jsonl`);
    writeFileSync(path, `${JSON.stringify(card)}\n`);
    const before = readFileSync(path, 'utf8');
    const result = await brief({ date: today, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('operation');
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('omc connectors source-map', () => {
  it('scores github repos by stars (1200, 120, 12, 3 -> 3, 2, 1, 0) and writes cards for the day', async () => {
    const result = await sourceMap({ query: 'agent loop', json: true, env });
    expect(result.exitCode).toBe(0);
    const cards = readFileSync(cardsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(cards.map((card: { maturity_score: number }) => card.maturity_score)).toEqual([3, 2, 1, 0]);
    expect(cards.every((card: { operation: string }) => card.operation === 'read')).toBe(true);
    const log = argvLog();
    expect(log).toContain('search/repositories');
    expectGetOnly();
  });

  it('leaves private and internal repositories out of the cards and the brief', async () => {
    writeFixture('repos', {
      items: [
        { full_name: 'a/public', html_url: 'https://github.com/a/public', stargazers_count: 10, description: 'public repo', private: false, visibility: 'public' },
        { full_name: 'a/secret', html_url: 'https://github.com/a/secret', stargazers_count: 9, description: 'CONFIDENTIAL REPO', private: true, visibility: 'private' },
        { full_name: 'a/internal', html_url: 'https://github.com/a/internal', stargazers_count: 8, description: 'INTERNAL REPO', private: true, visibility: 'internal' },
      ],
    });
    const result = await sourceMap({ query: 'agent loop', json: true, env });
    expect(result.exitCode).toBe(0);
    const cards = readFileSync(cardsPath(), 'utf8');
    expect(cards).toContain('a/public');
    expect(cards).not.toContain('a/secret');
    expect(cards).not.toContain('a/internal');
    expect(cards).not.toContain('CONFIDENTIAL');
    expect(cards).not.toContain('INTERNAL');
  });

  it('pins github.com even when GH_HOST names an Enterprise host', async () => {
    const result = await sourceMap({ query: 'agent loop', json: true, env: { ...env, GH_HOST: 'ghe.example.com' } });
    expect(result.exitCode).toBe(0);
    expect(argvLog()).toContain('api --hostname github.com -X GET');
    expectGetOnly();
  });
});

describe('omc connectors github-public-probe', () => {
  it('prints issue metadata and no body text', async () => {
    const result = await githubPublicProbe({ url: 'https://github.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toEqual(expect.objectContaining({ title: 'Issue title', state: 'open', comments: 2 }));
    expect(result.stdout).not.toContain('SECRET BODY TEXT');
  });

  it('refuses a URL that is not a GitHub issue or PR', async () => {
    const result = await githubPublicProbe({ url: 'https://example.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(argvLog()).toBe('');
  });
});

describe('omc connectors github-reply-monitor', () => {
  it('reports only comments after the cursor and keeps the cursor between runs', async () => {
    const url = 'https://github.com/o/r/issues/1';
    const first = await githubReplyMonitor({ issueUrl: url, since: '2026-12-01T00:00:00Z', json: true, env });
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).newComments.map((c: { id: number }) => c.id)).toEqual([11, 12]);
    expect(first.stdout).not.toContain('PRIVATE COMMENT TEXT');

    const second = await githubReplyMonitor({ issueUrl: url, json: true, env });
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).newComments).toEqual([]);
    expectGetOnly();
  });

  it('reads a pull request as one stream of issue comments, reviews and review comments, ordered by creation time', async () => {
    const url = 'https://github.com/o/r/pull/1';
    const first = await githubReplyMonitor({ issueUrl: url, since: '2026-12-01T00:00:00Z', json: true, env });
    expect(first.exitCode).toBe(0);
    const report = JSON.parse(first.stdout);
    expect(report.newComments.map((c: { kind: string; id: number }) => `${c.kind}:${c.id}`)).toEqual([
      'issue_comment:11',
      'review:31',
      'review_comment:21',
      'issue_comment:12',
      'review_comment:22',
    ]);
    expect(report.cursor).toBe('2026-12-04T00:00:00Z');
    expect(first.stdout).not.toMatch(/PRIVATE|PENDING/);
    expect(argvLog()).toContain('repos/o/r/pulls/1/reviews');
    expectGetOnly();
    const second = await githubReplyMonitor({ issueUrl: url, json: true, env });
    expect(JSON.parse(second.stdout).newComments).toEqual([]);
  });

  it('resumes from a cursor in the middle of the stream without repeating what was reported', async () => {
    mkdirSync(join(connectorsDir(), 'cursors'), { recursive: true });
    // The cursor the monitor writes after it reported the review comment 21 (the newest item, at 12:00:00Z).
    writeFileSync(
      join(connectorsDir(), 'cursors', 'o__r__1.json'),
      JSON.stringify({ issue: 'https://github.com/o/r/pull/1', since: '2026-12-02T12:00:00Z', seen_at_since: ['review_comment:21'] }),
    );
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/pull/1', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).newComments.map((c: { kind: string; id: number }) => `${c.kind}:${c.id}`)).toEqual([
      'issue_comment:12',
      'review_comment:22',
    ]);
  });

  it('asks for the cursor as since= and reads the next page after a full one', async () => {
    writePage('comments', 1, Array.from({ length: 100 }, (_, i) => issueComment(1000 + i, secondAt(i))));
    writePage('comments', 2, [issueComment(2000, '2026-12-05T00:00:00Z')]);
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).newComments).toHaveLength(101);
    expect(argvLog()).toContain('since=2026-12-01T00%3A00%3A00Z');
    expect(argvLog()).toContain('page=2');
    expect(argvLog()).not.toContain('page=3');
  });

  it('accepts a complete list of exactly 1,000 items after probing an empty page 11', async () => {
    for (let page = 1; page <= 10; page += 1) {
      writePage('comments', page, Array.from({ length: 100 }, (_, i) => issueComment(page * 1000 + i, secondAt(page * 100 + i))));
    }
    writePage('comments', 11, []);
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).newComments).toHaveLength(1000);
    expect(argvLog()).toContain('page=11');
    expect(existsSync(join(connectorsDir(), 'cursors', 'o__r__1.json'))).toBe(true);
  });

  it('stops with an error, and saves no cursor, when a list runs past 1000 items', async () => {
    for (let page = 1; page <= 10; page += 1) {
      writePage('comments', page, Array.from({ length: 100 }, (_, i) => issueComment(page * 1000 + i, secondAt(page * 100 + i))));
    }
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('more than 1000 items');
    // All ten pages were full; page 11 holds the item that proves the list is longer than the limit.
    expect(argvLog()).toContain('page=11');
    expect(existsSync(join(connectorsDir(), 'cursors', 'o__r__1.json'))).toBe(false);
  });

  it('leaves replies newer than the poll boundary for the next poll', async () => {
    const ref = { owner: 'o', repo: 'r', number: 1, kind: 'pull' as const };
    // The poll boundary keeps a reply that arrived after an earlier list was fetched out of this poll.
    const first = await repliesSince(ref, '2026-12-02T05:00:00Z', env, new Set(), '2026-12-02T10:00:00Z');
    expect(first.map((row) => `${row.kind}:${row.id}`)).toEqual(['review:31']);
    // The next poll starts at the reported cursor and still sees everything the boundary held back.
    const second = await repliesSince(ref, '2026-12-02T06:00:00Z', env, new Set(['review:31']), '2026-12-05T00:00:00Z');
    expect(second.map((row) => `${row.kind}:${row.id}`)).toEqual([
      'review_comment:21',
      'issue_comment:12',
      'review_comment:22',
    ]);
  });

  it('refuses a first run without --since, and reads nothing', async () => {
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('no cursor yet');
    expect(argvLog()).toBe('');
  });

  it('refuses an invalid --since without calling GitHub', async () => {
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: 'not-a-time', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--since must be an ISO time');
    expect(argvLog()).toBe('');
  });

  it('refuses a cursor file that is not valid JSON, and reads nothing', async () => {
    mkdirSync(join(connectorsDir(), 'cursors'), { recursive: true });
    writeFileSync(join(connectorsDir(), 'cursors', 'o__r__1.json'), '{not json');
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not valid JSON');
    expect(argvLog()).toBe('');
  });

  it('reports an item created in the cursor second when it appears after the first run, and only once', async () => {
    const url = 'https://github.com/o/r/issues/1';
    writeFixture('comments', [issueComment(11, '2026-12-03T00:00:05Z')]);
    const first = await githubReplyMonitor({ issueUrl: url, since: '2026-12-01T00:00:00Z', json: true, env });
    expect(JSON.parse(first.stdout).newComments.map((c: { id: number }) => c.id)).toEqual([11]);
    // A second reply lands in the same second, after the first run listed the comments.
    writeFixture('comments', [issueComment(11, '2026-12-03T00:00:05Z'), issueComment(12, '2026-12-03T00:00:05Z')]);
    const second = await githubReplyMonitor({ issueUrl: url, json: true, env });
    expect(JSON.parse(second.stdout).newComments.map((c: { id: number }) => c.id)).toEqual([12]);
    const third = await githubReplyMonitor({ issueUrl: url, json: true, env });
    expect(JSON.parse(third.stdout).newComments).toEqual([]);
  });

  it('an issue URL reads issue comments only, not the pull request endpoints', async () => {
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(argvLog()).toContain('issues/1/comments');
    expect(argvLog()).not.toContain('/pulls/');
  });

  it('leaves a reply after the snapshot boundary for the next poll and does not move the cursor past it', async () => {
    writeFixture('comments', [issueComment(11, '2026-12-03T00:00:05Z'), issueComment(13, '2999-01-01T00:00:00Z')]);
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).newComments.map((c: { id: number }) => c.id)).toEqual([11]);
    const saved = JSON.parse(readFileSync(join(connectorsDir(), 'cursors', 'o__r__1.json'), 'utf8'));
    expect(saved.since).toBe('2026-12-03T00:00:05Z');
  });

  it('refuses a private repository before any issue or comment call', async () => {
    writeFixture('repo-meta', { full_name: 'o/r', private: true });
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('private');
    expect(argvLog()).not.toContain('/comments');
  });

  it('refuses a private repository in the public probe before any issue call', async () => {
    writeFixture('repo-meta', { full_name: 'o/r', private: true });
    const result = await githubPublicProbe({ url: 'https://github.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('private');
    expect(argvLog()).not.toContain('issues/1');
  });

  it('rejects an issue URL that carries a login or a password, and calls nothing', async () => {
    const result = await githubReplyMonitor({ issueUrl: 'https://user:TOKEN@github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(argvLog()).toBe('');
  });

  it('stores an explicit --since as UTC with whole seconds', async () => {
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T12:00:00+01:00', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).since).toBe('2026-12-01T11:00:00Z');
  });

  it('an issue URL of a pull request reads its reviews and review comments too', async () => {
    // The issue payload of a pull request names it with pull_request; the URL says /issues/ and so does not.
    writeFixture('issue', { ...ISSUE_JSON, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/1' } });
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(argvLog()).toContain('repos/o/r/pulls/1/reviews');
    const kinds = JSON.parse(result.stdout).newComments.map((c: { kind: string; id: number }) => `${c.kind}:${c.id}`);
    expect(kinds).toEqual(expect.arrayContaining(['review:31', 'review_comment:21', 'issue_comment:11']));
    expect(kinds).not.toContain('review:34');
  });

  it('orders a review comment by its review: a comment drafted before the cursor is reported when its review is submitted after it', async () => {
    mkdirSync(join(connectorsDir(), 'cursors'), { recursive: true });
    writeFileSync(
      join(connectorsDir(), 'cursors', 'o__r__1.json'),
      JSON.stringify({ issue: 'https://github.com/o/r/pull/1', since: '2026-12-02T03:00:00Z', seen_at_since: [] }),
    );
    // Comment 41 was drafted at 01:00 in review 31, which was submitted at 06:00. Comment 42 is in pending review 34 and stays out.
    writePage('review-comments', 1, [
      { id: 41, html_url: 'https://github.com/o/r/pull/1#discussion_r41', pull_request_review_id: 31, created_at: '2026-12-02T01:00:00Z', updated_at: '2026-12-02T01:00:00Z', user: { login: 'd' }, body: 'PRIVATE REVIEW COMMENT' },
      { id: 42, html_url: 'https://github.com/o/r/pull/1#discussion_r42', pull_request_review_id: 34, created_at: '2026-12-02T02:00:00Z', updated_at: '2026-12-02T02:00:00Z', user: { login: 'e' }, body: 'PENDING REVIEW COMMENT' },
    ]);
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/pull/1', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).newComments.map((c: { kind: string; id: number }) => `${c.kind}:${c.id}`)).toEqual([
      'review:31',
      'review_comment:41',
      'issue_comment:12',
    ]);
    expect(result.stdout).not.toMatch(/PRIVATE|PENDING/);
  });

  it('lets an explicit --since later than the saved cursor replace the cursor', async () => {
    mkdirSync(join(connectorsDir(), 'cursors'), { recursive: true });
    writeFileSync(
      join(connectorsDir(), 'cursors', 'o__r__1.json'),
      JSON.stringify({ issue: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', seen_at_since: [] }),
    );
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', since: '2026-12-03T00:00:00Z', json: true, env });
    expect(result.exitCode).toBe(0);
    expect(argvLog()).toContain('since=2026-12-03T00%3A00%3A00Z');
    expect(argvLog()).not.toContain('since=2026-12-01');
  });

  it('names the recovery when a list past 1000 items meets a saved cursor', async () => {
    mkdirSync(join(connectorsDir(), 'cursors'), { recursive: true });
    writeFileSync(
      join(connectorsDir(), 'cursors', 'o__r__1.json'),
      JSON.stringify({ issue: 'https://github.com/o/r/issues/1', since: '2026-12-01T00:00:00Z', seen_at_since: [] }),
    );
    for (let page = 1; page <= 10; page += 1) {
      writePage('comments', page, Array.from({ length: 100 }, (_, i) => issueComment(page * 1000 + i, secondAt(page * 100 + i))));
    }
    const result = await githubReplyMonitor({ issueUrl: 'https://github.com/o/r/issues/1', json: true, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('more than 1000 items');
    expect(result.stderr).toContain('--since');
  });
});

describe('omc connectors command wiring', () => {
  let savedEnv: Record<string, string | undefined>;
  let stdoutText: string;
  let stderrText: string;

  beforeEach(() => {
    savedEnv = { OMC_CONNECTORS: process.env.OMC_CONNECTORS, OMC_STATE_DIR: process.env.OMC_STATE_DIR, PATH: process.env.PATH };
    process.env.OMC_CONNECTORS = '1';
    process.env.OMC_STATE_DIR = state;
    process.env.PATH = env.PATH;
    stdoutText = '';
    stderrText = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdoutText += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrText += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('passes --issue-url and --since through to the reply monitor and prints its JSON', async () => {
    await connectorsCommand().parseAsync(
      ['github-reply-monitor', '--issue-url', 'https://github.com/o/r/issues/1', '--since', '2026-12-01T00:00:00Z', '--json'],
      { from: 'user' },
    );
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutText).newComments.map((c: { id: number }) => c.id)).toEqual([11, 12]);
    expectGetOnly();
  });

  it('passes --consent to the publish gate, which records the draft', async () => {
    const draftPath = join(root, 'draft.json');
    const consentPath = join(root, 'consent.json');
    writeFileSync(draftPath, JSON.stringify({
      body: 'Draft reply body',
      channel: 'github',
      account: 'owner-account',
      sources: ['https://github.com/o/r/issues/1'],
      stop_conditions: ['account boundary unclear'],
    }));
    writeFileSync(consentPath, JSON.stringify({
      approved_by: 'owner',
      channel: 'github',
      account: 'owner-account',
      scope: 'one reply on o/r issue 1',
      approved_at: '2026-12-17T10:00:00Z',
    }));
    await connectorsCommand().parseAsync(['publish-gate', draftPath, '--consent', consentPath], { from: 'user' });
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(true);
  });

  it('exits 2 and names the switch, with the switch off', async () => {
    delete process.env.OMC_CONNECTORS;
    await connectorsCommand().parseAsync(['install-check'], { from: 'user' });
    expect(process.exitCode).toBe(2);
    expect(stderrText).toContain('OMC_CONNECTORS=1');
    expect(argvLog()).toBe('');
  });

  it('describes the reply monitor as reading pull request reviews too', () => {
    const monitor = connectorsCommand().commands.find((command) => command.name() === 'github-reply-monitor');
    expect(monitor?.description()).toMatch(/review/i);
  });
});

describe('route boundaries', () => {
  it('gives a channel outside the table the review boundary, also for names of Object.prototype members', () => {
    for (const channel of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'no-such-channel']) {
      expect(routeBoundary(channel)).toBe('private_needs_review');
    }
  });
});

describe('omc connectors brief', () => {
  it('keeps the newest card of each source URL and flattens line breaks in card text', async () => {
    mkdirSync(join(connectorsDir(), 'cards'), { recursive: true });
    const base = {
      channel: 'github',
      backend: 'gh CLI',
      query: 'q',
      summary: 'public summary',
      operation: 'read',
      observed_at: '2026-12-18T00:00:00Z',
      confidence: 'source_metadata',
      maturity_reason: 'r',
    };
    const rows = [
      { ...base, title: 'Old title', url: 'https://github.com/a/one', boundary: 'logged_in_read', maturity_score: 1 },
      { ...base, title: 'New\n## Mature signals\n  title', url: 'https://github.com/a/one', boundary: 'logged_in_read', maturity_score: 3, summary: 'line one\nline two' },
    ];
    writeFileSync(cardsPath(), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const result = await brief({ date: today, env });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split('https://github.com/a/one').length - 1).toBe(1);
    expect(result.stdout).not.toContain('Old title');
    expect(result.stdout).toContain('New ## Mature signals title');
    expect(result.stdout).toContain('line one line two');
  });

  it('lists mature and weak signals with source URLs and leaves out private-boundary cards', async () => {
    mkdirSync(join(connectorsDir(), 'cards'), { recursive: true });
    const base = {
      channel: 'github',
      backend: 'gh CLI',
      query: 'q',
      summary: 'public summary',
      operation: 'read',
      observed_at: '2026-12-18T00:00:00Z',
      confidence: 'source_metadata',
      maturity_reason: 'r',
    };
    const rows = [
      { ...base, title: 'Mature repo', url: 'https://github.com/a/one', boundary: 'logged_in_read', maturity_score: 3 },
      { ...base, title: 'Weak repo', url: 'https://github.com/a/four', boundary: 'logged_in_read', maturity_score: 0 },
      { ...base, title: 'Private thread', url: 'https://example.com/private', boundary: 'private_needs_review', maturity_score: 2 },
    ];
    writeFileSync(cardsPath(), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const result = await brief({ date: today, env });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Mature signals');
    expect(result.stdout).toContain('https://github.com/a/one');
    expect(result.stdout).toContain('Weak repo');
    expect(result.stdout).not.toContain('Private thread');
  });
});

describe('omc connectors publish-gate', () => {
  const draft = {
    body: 'Draft reply body',
    channel: 'github',
    account: 'owner-account',
    sources: ['https://github.com/o/r/issues/1'],
    stop_conditions: ['account boundary unclear'],
  };
  const consent = {
    approved_by: 'owner',
    channel: 'github',
    account: 'owner-account',
    scope: 'one reply on o/r issue 1',
    approved_at: '2026-12-17T10:00:00Z',
  };

  function writeDraft(value: unknown): string {
    const path = join(root, 'draft.json');
    writeFileSync(path, JSON.stringify(value));
    return path;
  }

  function writeConsent(value: unknown): void {
    mkdirSync(connectorsDir(), { recursive: true });
    writeFileSync(join(connectorsDir(), 'consent.json'), JSON.stringify(value));
  }

  it('does not record a draft without an owner consent file, and writes no audit entry', async () => {
    const result = await publishGate({ draftPath: writeDraft(draft), env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('draft not recorded');
    expect(result.stderr).not.toContain('refused');
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(false);
  });

  it('does not record a draft when the consent names another account', async () => {
    writeConsent({ ...consent, account: 'someone-else' });
    const result = await publishGate({ draftPath: writeDraft(draft), env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('draft not recorded');
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(false);
  });

  it('does not record a draft for a consent on another channel, and writes no audit entry', async () => {
    writeConsent({ ...consent, channel: 'x' });
    const result = await publishGate({ draftPath: writeDraft(draft), env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('channel');
    expect(result.stderr).toContain('draft not recorded');
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(false);
  });

  it('refuses a draft without stop conditions and writes no audit entry', async () => {
    writeConsent(consent);
    const result = await publishGate({ draftPath: writeDraft({ ...draft, stop_conditions: [] }), env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('draft is invalid');
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(false);
  });

  it('refuses a consent whose approver is not the owner and writes no audit entry', async () => {
    writeConsent({ ...consent, approved_by: 'agent' });
    const result = await publishGate({ draftPath: writeDraft(draft), env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('consent is invalid');
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(false);
  });

  it('reads the consent from --consent instead of the state root', async () => {
    const consentPath = join(root, 'elsewhere-consent.json');
    writeFileSync(consentPath, JSON.stringify(consent));
    const result = await publishGate({ draftPath: writeDraft(draft), consentPath, env });
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(connectorsDir(), 'audit.jsonl'))).toBe(true);
  });

  it('records the body, account, sources, stop conditions and consent scope with consent', async () => {
    writeConsent(consent);
    const result = await publishGate({ draftPath: writeDraft(draft), env });
    expect(result.exitCode).toBe(0);
    const entry = JSON.parse(readFileSync(join(connectorsDir(), 'audit.jsonl'), 'utf8').trim());
    expect(entry).toEqual(
      expect.objectContaining({
        body: 'Draft reply body',
        account: 'owner-account',
        sources: ['https://github.com/o/r/issues/1'],
        stop_conditions: ['account boundary unclear'],
        consent_scope: 'one reply on o/r issue 1',
      }),
    );
    expect(typeof entry.at).toBe('string');
  });
});
