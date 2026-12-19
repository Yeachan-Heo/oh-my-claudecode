import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { integrationBranchCommand } from '../integration-branch.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let root: string;
let repo: string;
let printed: string[];

beforeEach(() => {
  // The command runs git with the process environment; CI runners have no global git identity.
  vi.stubEnv('GIT_AUTHOR_NAME', 'Test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.invalid');
  vi.stubEnv('GIT_COMMITTER_NAME', 'Test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.invalid');
  root = mkdtempSync(join(tmpdir(), 'omc-integration-cli-test-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '.omc/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'checkout', '-q', '-b', 'a');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'a');
  git(repo, 'checkout', '-q', 'main');

  printed = [];
  vi.spyOn(console, 'log').mockImplementation((text: unknown) => {
    printed.push(String(text));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

function lastPayload(): Record<string, unknown> {
  return JSON.parse(printed[printed.length - 1]) as Record<string, unknown>;
}

describe('integration-branch command', () => {
  it('exposes configure, status and sync', () => {
    const names = integrationBranchCommand().commands.map((command) => command.name());
    expect(names).toEqual(['configure', 'status', 'sync']);
  });

  it('prints JSON for configure, status and sync against a real repository', async () => {
    const command = integrationBranchCommand();
    await command.parseAsync(
      [
        'configure',
        '--repo-path',
        repo,
        '--base-ref',
        'main',
        '--integration-branch',
        'integration',
        '--source-branch',
        'a',
      ],
      { from: 'user' },
    );
    expect(lastPayload().status).toBe('configured');
    expect(process.exitCode).toBe(0);

    await command.parseAsync(['status', '--repo-path', repo], { from: 'user' });
    expect(lastPayload().status).toBe('drifted');

    await command.parseAsync(['sync', '--repo-path', repo, '--execute'], { from: 'user' });
    expect(lastPayload().status).toBe('synced');
    expect(process.exitCode).toBe(0);
  });

  it('exits 1 with merge_failed when two sources conflict, so a script does not read the failed merge as success', async () => {
    git(repo, 'checkout', '-q', '-b', 'c', 'main');
    writeFileSync(join(repo, 'a.txt'), 'other\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'c');
    git(repo, 'checkout', '-q', 'main');
    const command = integrationBranchCommand();
    await command.parseAsync(
      ['configure', '--repo-path', repo, '--base-ref', 'main', '--integration-branch', 'integration', '--source-branch', 'a', '--source-branch', 'c'],
      { from: 'user' },
    );

    await command.parseAsync(['sync', '--repo-path', repo, '--execute'], { from: 'user' });
    expect(lastPayload().status).toBe('merge_failed');
    expect(process.exitCode).toBe(1);
  });

  it('exits 2 with invalid_state when --execute refuses a dirty integration checkout', async () => {
    const command = integrationBranchCommand();
    await command.parseAsync(
      ['configure', '--repo-path', repo, '--base-ref', 'main', '--integration-branch', 'integration', '--source-branch', 'a'],
      { from: 'user' },
    );
    await command.parseAsync(['sync', '--repo-path', repo, '--execute'], { from: 'user' });
    expect(process.exitCode).toBe(0);

    git(repo, 'checkout', '-q', 'a');
    writeFileSync(join(repo, 'a3.txt'), 'a3\n');
    git(repo, 'add', 'a3.txt');
    git(repo, 'commit', '-q', '-m', 'a3');
    git(repo, 'checkout', '-q', 'integration');
    writeFileSync(join(repo, 'dirty.txt'), 'dirty\n');

    await command.parseAsync(['sync', '--repo-path', repo, '--execute'], { from: 'user' });
    expect(lastPayload().status).toBe('invalid_state');
    expect(process.exitCode).toBe(2);
  });

  it('exits 2 with an invalid_state payload when the plan is missing', async () => {
    await integrationBranchCommand().parseAsync(['status', '--repo-path', repo], { from: 'user' });
    expect(lastPayload().status).toBe('invalid_state');
    expect(process.exitCode).toBe(2);
  });
});
