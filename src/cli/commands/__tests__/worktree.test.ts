import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

let root: string;
let repo: string;
let copy: string;

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, stdio: 'pipe' });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-cli-test-')));
  repo = join(root, 'app');
  copy = join(root, 'copy');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'worktree', 'add', '-q', '--detach', copy, 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function runWorktree(args: string[]): Promise<void> {
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  const { buildProgram } = await import('../../index.js');
  await buildProgram().parseAsync(['worktree', ...args], { from: 'user' });
}

describe('omc worktree report', () => {
  it('prints the report as JSON with schemaVersion 1', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });

    await runWorktree(['report', '--repo', repo, '--json']);

    const report = JSON.parse(lines.join('\n'));
    expect(report.schemaVersion).toBe(1);
    expect(report.entries.map((entry: { path: string }) => entry.path)).toEqual([copy]);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits with code 2 for a --repo that does not exist', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });

    await runWorktree(['report', '--repo', join(root, 'missing')]);

    expect(process.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('is not a directory');
  });

  it('exits with code 2 for an --idle-days value that is not a whole number', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runWorktree(['report', '--repo', repo, '--idle-days', 'soon'])).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('omc worktree create', () => {
  it('creates the task folder with one copy per repository and prints it as JSON', async () => {
    const workspace = join(root, 'shop');
    mkdirSync(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '{}\n');
    for (const name of ['backend', 'frontend']) {
      const path = join(workspace, name);
      mkdirSync(path);
      git(path, 'init', '-q', '-b', 'main');
      writeFileSync(join(path, 'README.md'), 'base\n');
      git(path, 'add', '.');
      git(path, 'commit', '-q', '-m', 'base');
    }
    vi.stubEnv('HOME', join(root, 'home'));
    mkdirSync(join(root, 'home'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    const cwd = process.cwd();
    process.chdir(workspace);
    try {
      await runWorktree(['create', 'login', '--repos', 'backend,frontend', '--json']);
    } finally {
      process.chdir(cwd);
    }

    const result = JSON.parse(lines.join('\n'));
    expect(result.success).toBe(true);
    expect(result.copies.map((copy: { name: string }) => copy.name)).toEqual(['backend', 'frontend']);
    expect(result.folder).toBe(join(root, 'home', 'Workspace', 'omc-worktrees', 'task', 'shop-login'));
    expect(process.exitCode).toBeUndefined();
  });
});
