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
  viewIssueText,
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
    // No real gh hosts file and no real token: the view memory stays off unless a test sets a token.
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

  it('accepts only an owner/name repository from gh repo view', async () => {
    expect(await repoName(async () => 'o/r\n')).toBe('o/r');
    await expect(repoName(async () => 'not a repo\n')).rejects.toBeInstanceOf(GhError);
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

  it('reads one issue text through the view memory: a second read does not call gh', async () => {
    setEnv({ GH_TOKEN: 'fake-token-for-tests', CLAUDE_PLUGIN_DATA: join(dir, 'plugin-data') });
    let fetches = 0;
    const run: GhRunner = async (args) => {
      fetches += 1;
      return `Upload fails\n${args.join(' ')}\n`;
    };

    const first = await viewIssueText(run, 'o/r', 7);
    const second = await viewIssueText(run, 'o/r', 7);

    expect(fetches).toBe(1);
    expect(second).toBe(first);
    expect(first).toContain('issue view 7');
  });
});
