import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  GhError,
  GhMissingError,
  defaultGhRunner,
  listIssues,
  repoName,
  viewIssue,
  viewIssueComments,
  type GhRunner,
} from '../gh.js';

const ENV_KEYS = ['PATH', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GH_HOST', 'CLAUDE_PLUGIN_DATA'] as const;

function setEnv(patch: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    const value = patch[key];
    if (value === undefined) {
      if (key in patch) delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe('tracker gh wrapper', () => {
  let dir: string;
  let saved: Partial<Record<(typeof ENV_KEYS)[number], string>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-tracker-gh-'));
    saved = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    // No real gh hosts file, so no test reads a user's gh configuration.
    setEnv({ GH_CONFIG_DIR: join(dir, 'no-gh-config') });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists issues with the search, state and json fields and keeps label names only', async () => {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      return JSON.stringify([
        {
          number: 2,
          title: 'Upload fails',
          body: 'at src/upload/client.py:10',
          state: 'OPEN',
          labels: [{ name: 'bug' }],
          url: 'https://github.com/o/r/issues/2',
        },
        { number: 'not-a-number', title: 'dropped' },
      ]);
    };

    const issues = await listIssues(run, 'o/r', { search: 'upload fails', limit: 20 });

    expect(calls[0]).toEqual([
      'issue',
      'list',
      '--repo',
      'o/r',
      '--state',
      'all',
      '--limit',
      '20',
      '--search',
      'upload fails',
      '--json',
      'number,title,body,state,labels,url',
    ]);
    expect(issues).toEqual([
      {
        number: 2,
        title: 'Upload fails',
        body: 'at src/upload/client.py:10',
        state: 'OPEN',
        labels: ['bug'],
        url: 'https://github.com/o/r/issues/2',
      },
    ]);
  });

  it('names the repository with its host, so later gh calls reach the same host', async () => {
    const enterprise = async () => JSON.stringify({ nameWithOwner: 'o/r', url: 'https://ghe.example.com/o/r' });

    expect(await repoName(enterprise)).toBe('ghe.example.com/o/r');
    expect(await repoName(async () => JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' }))).toBe(
      'github.com/o/r',
    );
  });

  it('refuses a repository name that is not owner/name', async () => {
    const bad = async () => JSON.stringify({ nameWithOwner: 'not a repo', url: 'https://github.com/x' });

    await expect(repoName(bad)).rejects.toBeInstanceOf(GhError);
  });

  it('reports a missing gh binary as GhMissingError with the install hint', async () => {
    // An empty PATH directory: no gh can be found.
    setEnv({ PATH: dir });
    await expect(defaultGhRunner(['repo', 'view'])).rejects.toBeInstanceOf(GhMissingError);
    await expect(defaultGhRunner(['repo', 'view'])).rejects.toThrow('https://cli.github.com');
  });

  it.skipIf(process.platform === 'win32')('turns a failing gh into GhError carrying its stderr', async () => {
    const fakeGh = join(dir, 'bin');
    mkdirSync(fakeGh);
    writeFileSync(join(fakeGh, 'gh'), '#!/bin/sh\necho "auth required" >&2\nexit 1\n');
    chmodSync(join(fakeGh, 'gh'), 0o755);
    setEnv({ PATH: `${fakeGh}:${process.env.PATH ?? ''}` });

    const failure = defaultGhRunner(['issue', 'list']);
    await expect(failure).rejects.toBeInstanceOf(GhError);
    await expect(failure).rejects.toThrow('auth required');
  });

  it('reads one issue as JSON with gh issue view, with the fields the tracker needs', async () => {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      return JSON.stringify({
        number: 7,
        title: 'Upload fails',
        body: 'at src/upload/client.py:10',
        state: 'OPEN',
        labels: [{ name: 'bug' }],
        url: 'https://github.com/o/r/issues/7',
      });
    };

    const issue = await viewIssue(run, 'github.com/o/r', 7);

    expect(calls[0]).toEqual(['issue', 'view', '7', '--repo', 'github.com/o/r', '--json', 'number,title,body,state,labels,url']);
    expect(issue).toEqual({
      number: 7,
      title: 'Upload fails',
      body: 'at src/upload/client.py:10',
      state: 'OPEN',
      labels: ['bug'],
      url: 'https://github.com/o/r/issues/7',
    });
  });

  it('refuses a gh issue view reply that is not an issue', async () => {
    await expect(viewIssue(async () => '{"title": "no number"}', 'o/r', 7)).rejects.toBeInstanceOf(GhError);
  });

  it('reads the comment bodies of one issue', async () => {
    const run: GhRunner = async () => JSON.stringify({ comments: [{ body: 'Duplicate of #3' }, { author: 'x' }] });

    expect(await viewIssueComments(run, 'o/r', 7)).toEqual(['Duplicate of #3']);
  });
});
