import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prBindCommand, prListCommand, prUnbindCommand } from '../cli/commands/pr.js';
import { sessionSearchCommand } from '../cli/commands/session-search.js';
import { bindPullRequest, unbindPullRequest } from '../features/session-pr/bind.js';
import { parsePrNumber, parsePrReference, repositoryOf } from '../features/session-pr/refs.js';
import { listPullRequestBindings } from '../features/session-pr/store.js';
import { encodeProjectPath } from '../features/session-history-search/index.js';

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_SESSION_PR',
  'OMC_STATE_DIR',
  'OMC_DISABLE_MULTIREPO',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
] as const;

const PR_123 = { number: 123, url: 'https://github.com/o/r/pull/123', state: 'OPEN' };

let saved: Record<string, string | undefined>;
let root: string;

function ghStub(body: unknown = PR_123) {
  return vi.fn((_args: readonly string[]) => JSON.stringify(body));
}

function bindingFile(sessionId: string): string {
  return join(root, '.omc', 'state', 'sessions', sessionId, 'pr.json');
}

function writeTranscript(filePath: string, entries: Array<Record<string, unknown>>): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-session-pr-')));
  // Non-git directories keep state under $HOME/.omc, so HOME is this test's root.
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_SESSION_PR = '1';
  process.env.OMC_STATE_DIR = '';
  process.env.OMC_DISABLE_MULTIREPO = '1';
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CLAUDE_SESSION_ID;
  delete process.env.CLAUDECODE_SESSION_ID;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  vi.restoreAllMocks();
});

describe('pull request references', () => {
  it.each([
    ['123', 123, '123'],
    ['#123', 123, '123'],
    ['https://github.com/o/r/pull/123', 123, 'https://github.com/o/r/pull/123'],
  ])('accepts %s', (input, number, target) => {
    expect(parsePrReference(input)).toEqual({ number, target });
  });

  it.each([
    'abc', '0', '0123', '1234567890', '#', '', '#0',
    'https://github.com/o/r/issues/123',
    'https://github.com/o/r/pull/123?tab=files',
  ])('rejects %j', (input) => {
    expect(() => parsePrReference(input)).toThrow();
  });

  it('parses the --pr filter as a bare number only', () => {
    expect(parsePrNumber('123')).toBe(123);
    expect(() => parsePrNumber('#123')).toThrow();
    expect(() => parsePrNumber('abc')).toThrow();
  });
});

describe('binding a pull request to a session', () => {
  it('resolves through gh on every bind, writes one entry, and reports already bound on repeat', () => {
    const gh = ghStub();
    const reference = parsePrReference('123');

    const first = bindPullRequest({ directory: root, sessionId: 'S1', reference, gh });
    expect(first.status).toBe('bound');
    expect(first.binding.url).toBe(PR_123.url);
    expect(gh).toHaveBeenCalledWith(['pr', 'view', '123', '--json', 'number,url,state']);

    const second = bindPullRequest({ directory: root, sessionId: 'S1', reference, gh });
    expect(second.status).toBe('already-bound');
    expect(gh).toHaveBeenCalledTimes(2);

    const file = JSON.parse(readFileSync(bindingFile('S1'), 'utf-8')) as { bindings: unknown[] };
    expect(file.bindings).toHaveLength(1);
  });

  it('passes a URL reference to gh unchanged', () => {
    const gh = ghStub();
    bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference(PR_123.url), gh });
    expect(gh).toHaveBeenCalledWith(['pr', 'view', PR_123.url, '--json', 'number,url,state']);
  });

  it('writes nothing when gh fails', () => {
    const gh = vi.fn(() => {
      throw new Error('gh exited with code 1');
    });
    expect(() => bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference('123'), gh })).toThrow();
    expect(existsSync(bindingFile('S1'))).toBe(false);
  });

  it('rejects a gh answer for a different pull request number', () => {
    const gh = ghStub({ ...PR_123, number: 124 });
    expect(() => bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference('123'), gh })).toThrow();
    expect(existsSync(bindingFile('S1'))).toBe(false);
  });
});

describe('listing and unbinding', () => {
  it('binds one number from two repositories as two pull requests', () => {
    bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference('123'), gh: ghStub() });
    const other = bindPullRequest({
      directory: root,
      sessionId: 'S1',
      reference: parsePrReference('123'),
      gh: ghStub({ number: 123, url: 'https://github.com/x/y/pull/123', state: 'OPEN' }),
    });
    expect(other.status).toBe('bound');
    expect(listPullRequestBindings({ directory: root, sessionId: 'S1' }).map((entry) => entry.binding.repository))
      .toEqual(['github.com/o/r', 'github.com/x/y']);

    expect(() => unbindPullRequest({ directory: root, sessionId: 'S1', number: 123 })).toThrow('bound in 2 repositories');
    expect(listPullRequestBindings({ directory: root, sessionId: 'S1' })).toHaveLength(2);
    expect(unbindPullRequest({ directory: root, sessionId: 'S1', number: 123, repository: 'github.com/x/y' })).toBe(true);
    expect(listPullRequestBindings({ directory: root, sessionId: 'S1' }).map((entry) => entry.binding.repository))
      .toEqual(['github.com/o/r']);
  });

  it('names a repository from its pull request URL, lower-cased', () => {
    expect(repositoryOf('https://GitHub.com/O/R/pull/1')).toBe('github.com/o/r');
    expect(() => repositoryOf('https://github.com/o/r/issues/1')).toThrow('Not a pull request URL');
  });

  it('lists sessions bound to a pull request and filters by number', () => {
    bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference('123'), gh: ghStub() });
    bindPullRequest({ directory: root, sessionId: 'S2', reference: parsePrReference('456'), gh: ghStub({ number: 456, url: 'https://github.com/o/r/pull/456', state: 'MERGED' }) });

    expect(listPullRequestBindings({ directory: root, prNumber: 123 }).map((entry) => entry.sessionId)).toEqual(['S1']);
    expect(listPullRequestBindings({ directory: root }).map((entry) => entry.sessionId)).toEqual(['S1', 'S2']);
  });

  it('unbinds once and then reports nothing to remove', () => {
    bindPullRequest({ directory: root, sessionId: 'S1', reference: parsePrReference('123'), gh: ghStub() });

    expect(unbindPullRequest({ directory: root, sessionId: 'S1', number: 123 })).toBe(true);
    expect(unbindPullRequest({ directory: root, sessionId: 'S1', number: 123 })).toBe(false);
    expect(listPullRequestBindings({ directory: root, sessionId: 'S1' })).toEqual([]);
  });
});

describe('omc pr command', () => {
  it('exits 1 and names the switch when OMC_SESSION_PR is not set', () => {
    delete process.env.OMC_SESSION_PR;
    const gh = ghStub();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(prBindCommand('123', { session: 'S1', cwd: root, gh })).toBe(1);
    expect(errors.mock.calls.join('\n')).toContain('OMC_SESSION_PR');
    expect(gh).not.toHaveBeenCalled();
  });

  it('rejects a malformed reference before calling gh', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gh = ghStub();

    expect(prBindCommand('abc', { session: 'S1', cwd: root, gh })).toBe(1);
    expect(gh).not.toHaveBeenCalled();
  });

  it('prints the resolved URL on bind and says already bound on repeat', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const gh = ghStub();

    expect(prBindCommand('123', { session: 'S1', cwd: root, gh })).toBe(0);
    expect(log.mock.calls.join('\n')).toContain(PR_123.url);

    log.mockClear();
    expect(prBindCommand('123', { session: 'S1', cwd: root, gh })).toBe(0);
    expect(log.mock.calls.join('\n')).toContain('already bound');
    // gh resolves on every bind (see bindPullRequest in features/session-pr/bind.ts), so each command calls it once.
    expect(gh).toHaveBeenCalledTimes(2);
    const file = JSON.parse(readFileSync(bindingFile('S1'), 'utf-8')) as { bindings: unknown[] };
    expect(file.bindings).toHaveLength(1);
  });

  it('exits 1 and writes nothing when gh fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gh = vi.fn(() => {
      throw new Error('gh exited with code 1');
    });

    expect(prBindCommand('123', { session: 'S1', cwd: root, gh })).toBe(1);
    expect(existsSync(bindingFile('S1'))).toBe(false);
  });

  it('takes the session from CLAUDE_SESSION_ID when --session is absent', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.CLAUDE_SESSION_ID = 'S9';

    expect(prBindCommand('123', { cwd: root, gh: ghStub() })).toBe(0);
    expect(existsSync(bindingFile('S9'))).toBe(true);
  });

  it('takes the session from CLAUDE_CODE_SESSION_ID first and skips empty launch ids', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.CLAUDE_CODE_SESSION_ID = 'S7';
    process.env.CLAUDE_SESSION_ID = 'S9';

    expect(prBindCommand('123', { cwd: root, gh: ghStub() })).toBe(0);
    expect(existsSync(bindingFile('S7'))).toBe(true);
    expect(existsSync(bindingFile('S9'))).toBe(false);

    process.env.CLAUDE_CODE_SESSION_ID = '  ';
    expect(prBindCommand('123', { cwd: root, gh: ghStub() })).toBe(0);
    expect(existsSync(bindingFile('S9'))).toBe(true);
  });

  it('exits 1 when no session id can be resolved', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(prBindCommand('123', { cwd: root, gh: ghStub() })).toBe(1);
    expect(errors).toHaveBeenCalled();
  });

  it('lists sessions for --pr and prints nothing after unbind', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    prBindCommand('123', { session: 'S1', cwd: root, gh: ghStub() });

    expect(prListCommand({ cwd: root, pr: '123' })).toBe(0);
    expect(log.mock.calls.join('\n')).toContain('S1');

    expect(prUnbindCommand('123', { session: 'S1', cwd: root })).toBe(0);
    log.mockClear();
    expect(prListCommand({ cwd: root, session: 'S1' })).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('omc session search --pr', () => {
  it('returns only hits from sessions bound to the pull request', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-session-pr-repo-')));
    const originalCwd = process.cwd();
    try {
      execFileSync('git', ['init', '-q', repo]);
      // Search trusts the process working tree: a workingDirectory in another repository is replaced.
      process.chdir(repo);
      const projectDir = join(root, 'claude', 'projects', encodeProjectPath(repo));
      writeTranscript(join(projectDir, 'S1.jsonl'), [
        { sessionId: 'S1', cwd: repo, message: { role: 'assistant', content: 'deploy staging' } },
      ]);
      writeTranscript(join(projectDir, 'S2.jsonl'), [
        { sessionId: 'S2', cwd: repo, message: { role: 'assistant', content: 'deploy production' } },
      ]);
      bindPullRequest({ directory: repo, sessionId: 'S1', reference: parsePrReference('123'), gh: ghStub() });
      expect(listPullRequestBindings({ directory: repo, prNumber: 123 }).map((entry) => entry.sessionId)).toEqual(['S1']);

      const baseline = await sessionSearchCommand('deploy', { workingDirectory: repo, json: true }, { log: vi.fn() });
      expect(baseline.results.map((result) => result.sessionId).sort()).toEqual(['S1', 'S2']);

      const report = await sessionSearchCommand(
        'deploy',
        { pr: 123, workingDirectory: repo, json: true },
        { log: vi.fn() },
      );

      expect(report.results.map((result) => result.sessionId)).toEqual(['S1']);
      expect(report.totalMatches).toBe(1);
    } finally {
      process.chdir(originalCwd);
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('refuses --pr without OMC_SESSION_PR', async () => {
    delete process.env.OMC_SESSION_PR;
    await expect(
      sessionSearchCommand('deploy', { pr: 123, workingDirectory: root }, { log: vi.fn() }),
    ).rejects.toThrow('OMC_SESSION_PR');
  });

  it('refuses --pr with a --project scope other than current', async () => {
    await expect(
      sessionSearchCommand('deploy', { pr: 123, project: 'all', workingDirectory: root }, { log: vi.fn() }),
    ).rejects.toThrow('current project only');
  });

  it('reads bindings from the main repository when searching from a linked worktree', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-session-pr-main-')));
    const worktreeParent = realpathSync(mkdtempSync(join(tmpdir(), 'omc-session-pr-wt-')));
    const worktree = join(worktreeParent, 'linked');
    const originalCwd = process.cwd();
    try {
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
      execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', worktree, '-b', 'linked']);
      bindPullRequest({ directory: repo, sessionId: 'S1', reference: parsePrReference('123'), gh: ghStub() });
      const projectDir = join(root, 'claude', 'projects', encodeProjectPath(worktree));
      writeTranscript(join(projectDir, 'S1.jsonl'), [
        { sessionId: 'S1', cwd: worktree, message: { role: 'assistant', content: 'deploy staging' } },
      ]);
      process.chdir(worktree);

      const report = await sessionSearchCommand(
        'deploy',
        { pr: 123, workingDirectory: worktree, json: true },
        { log: vi.fn() },
      );
      expect(report.results.map((result) => result.sessionId)).toEqual(['S1']);
    } finally {
      process.chdir(originalCwd);
      rmSync(worktreeParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('omc pr and omc session search through the CLI', () => {
  it.skipIf(process.platform === 'win32')('binds from a subdirectory to the repository root and filters search with --pr', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-session-pr-cli-')));
    const sub = join(repo, 'src');
    const binDir = join(root, 'bin');
    const originalCwd = process.cwd();
    const savedPath = process.env.PATH;
    try {
      execFileSync('git', ['init', '-q', repo]);
      mkdirSync(sub);
      // A stub gh on PATH answers the pull request lookup that `pr bind` runs.
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'gh'), `#!/bin/sh\necho '${JSON.stringify(PR_123)}'\n`);
      chmodSync(join(binDir, 'gh'), 0o755);
      process.env.PATH = `${binDir}:${savedPath}`;
      process.env.CLAUDE_CODE_SESSION_ID = 'S1';
      const projectDir = join(root, 'claude', 'projects', encodeProjectPath(repo));
      writeTranscript(join(projectDir, 'S1.jsonl'), [
        { sessionId: 'S1', cwd: repo, message: { role: 'assistant', content: 'deploy staging' } },
      ]);
      writeTranscript(join(projectDir, 'S2.jsonl'), [
        { sessionId: 'S2', cwd: repo, message: { role: 'assistant', content: 'deploy production' } },
      ]);
      process.chdir(sub);

      vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
      vi.resetModules();
      const { buildProgram } = await import('../cli/index.js');
      vi.unstubAllEnvs();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await buildProgram().parseAsync(['node', 'omc', 'pr', 'bind', '123']);
      expect(existsSync(join(repo, '.omc', 'state', 'sessions', 'S1', 'pr.json'))).toBe(true);
      expect(existsSync(join(sub, '.omc'))).toBe(false);

      log.mockClear();
      await buildProgram().parseAsync(['node', 'omc', 'session', 'search', 'deploy', '--pr', '123', '--json']);
      const report = JSON.parse(String(log.mock.calls[0][0])) as { results: Array<{ sessionId: string }> };
      expect(report.results.map((result) => result.sessionId)).toEqual(['S1']);
    } finally {
      process.env.PATH = savedPath;
      process.chdir(originalCwd);
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
