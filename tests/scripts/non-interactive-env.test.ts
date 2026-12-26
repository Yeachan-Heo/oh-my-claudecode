// Tests of scripts/lib/non-interactive-env.mjs, which SessionStart uses to write git and pager defaults to CLAUDE_ENV_FILE.
// The unit cases check which lines are written. The integration cases source the written file in bash and run git with it:
// a plain git command and a conflicted rebase finish, and `git rebase -i` fails with an error instead of waiting for an editor.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureNonInteractiveEnv } from '../../scripts/lib/non-interactive-env.mjs';

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `omc-non-interactive-env-${prefix}-`));
  created.push(dir);
  return dir;
}

const DEFAULT_LINES = [
  'export GIT_TERMINAL_PROMPT=0',
  'export GIT_PAGER=cat',
  'export PAGER=cat',
  'export GIT_EDITOR=true',
  'export GIT_SEQUENCE_EDITOR=false',
];

describe('ensureNonInteractiveEnv', () => {
  it('writes the five defaults when the process has none of them', () => {
    const file = join(tempDir('empty'), 'claude-env');
    ensureNonInteractiveEnv(file, {});
    expect(readFileSync(file, 'utf8')).toBe(`${DEFAULT_LINES.join('\n')}\n`);
  });

  it('writes nothing for a variable the process already has, including an empty one', () => {
    const file = join(tempDir('user'), 'claude-env');
    ensureNonInteractiveEnv(file, { GIT_EDITOR: 'vim', GIT_PAGER: '', PAGER: 'less' });
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('GIT_EDITOR');
    expect(text).not.toContain('GIT_PAGER');
    expect(text).not.toContain('PAGER=');
    expect(text.split('\n').filter((line) => line.includes('GIT_TERMINAL_PROMPT'))).toEqual(['export GIT_TERMINAL_PROMPT=0']);
  });

  it('does not write the same line again when a resumed session reuses the file', () => {
    const file = join(tempDir('resume'), 'claude-env');
    ensureNonInteractiveEnv(file, {});
    const first = readFileSync(file, 'utf8');
    ensureNonInteractiveEnv(file, {});
    expect(readFileSync(file, 'utf8')).toBe(first);
  });

  it('keeps lines that are already in the file and appends the missing ones after them', () => {
    const file = join(tempDir('existing'), 'claude-env');
    writeFileSync(file, 'export OMC_INITIALIZED=true\nexport GIT_PAGER=cat\n');
    ensureNonInteractiveEnv(file, {});
    expect(readFileSync(file, 'utf8')).toBe(
      'export OMC_INITIALIZED=true\nexport GIT_PAGER=cat\nexport GIT_TERMINAL_PROMPT=0\nexport PAGER=cat\nexport GIT_EDITOR=true\nexport GIT_SEQUENCE_EDITOR=false\n',
    );
  });

  it('starts a new line when the file does not end with one', () => {
    const file = join(tempDir('no-newline'), 'claude-env');
    writeFileSync(file, 'export OMC_INITIALIZED=true');
    ensureNonInteractiveEnv(file, {});
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines[0]).toBe('export OMC_INITIALIZED=true');
    expect(lines.slice(1, 6)).toEqual(DEFAULT_LINES);
  });

  it('leaves GIT_EDITOR unset when git has a core.editor, so the configured editor stays in use', () => {
    const root = tempDir('core-editor');
    const config = join(root, 'gitconfig');
    writeFileSync(config, '[core]\n\teditor = vim\n');
    const file = join(root, 'claude-env');
    ensureNonInteractiveEnv(file, { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config });
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('GIT_EDITOR=');
    expect(text).toContain('export GIT_SEQUENCE_EDITOR=false');
  });

  it('does nothing without a file path', () => {
    expect(() => ensureNonInteractiveEnv(undefined, {})).not.toThrow();
    expect(() => ensureNonInteractiveEnv('', {})).not.toThrow();
  });

  it('does not throw when the file cannot be written', () => {
    const dir = tempDir('blocked');
    expect(() => ensureNonInteractiveEnv(join(dir, 'missing', 'claude-env'), {})).not.toThrow();
  });
});

// Runs `command...` in a shell that has sourced `envFile` first, with a clean environment and no reader on stdin.
function runWithEnvFile(envFile: string, cwd: string, command: string[], home: string) {
  return spawnSync('bash', ['-c', '. "$0"; exec "$@"', envFile, ...command], {
    cwd,
    input: '',
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'omc test',
      GIT_AUTHOR_EMAIL: 'omc@example.invalid',
      GIT_COMMITTER_NAME: 'omc test',
      GIT_COMMITTER_EMAIL: 'omc@example.invalid',
    },
  });
}

function git(repo: string, envFile: string, home: string, args: string[]) {
  return runWithEnvFile(envFile, repo, ['git', '-c', 'commit.gpgsign=false', ...args], home);
}

describe.skipIf(process.platform === 'win32')('the written defaults in a bash shell', () => {
  function setup(): { repo: string; envFile: string; home: string } {
    const root = tempDir('shell');
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(home);
    mkdirSync(repo);
    const envFile = join(root, 'claude-env');
    ensureNonInteractiveEnv(envFile, {});
    expect(git(repo, envFile, home, ['init', '-q', '-b', 'main']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    expect(git(repo, envFile, home, ['add', 'a.txt']).status).toBe(0);
    expect(git(repo, envFile, home, ['commit', '-q', '-m', 'base']).status).toBe(0);
    return { repo, envFile, home };
  }

  it('git log finishes at once', () => {
    const { repo, envFile, home } = setup();
    const result = git(repo, envFile, home, ['log', '--oneline', '-n', '1']);
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('base');
  });

  it('git rebase -i fails with an editor error instead of waiting', () => {
    const { repo, envFile, home } = setup();
    writeFileSync(join(repo, 'a.txt'), 'second\n');
    expect(git(repo, envFile, home, ['commit', '-q', '-am', 'second']).status).toBe(0);
    const result = git(repo, envFile, home, ['rebase', '-i', 'HEAD~1']);
    expect(result.signal).toBeNull();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/editor/i);
  });

  it('git rebase --continue finishes a conflicted rebase at once', () => {
    const { repo, envFile, home } = setup();
    expect(git(repo, envFile, home, ['checkout', '-q', '-b', 'feature']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'feature\n');
    expect(git(repo, envFile, home, ['commit', '-q', '-am', 'feature']).status).toBe(0);
    expect(git(repo, envFile, home, ['checkout', '-q', 'main']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    expect(git(repo, envFile, home, ['commit', '-q', '-am', 'main']).status).toBe(0);
    expect(git(repo, envFile, home, ['checkout', '-q', 'feature']).status).toBe(0);
    expect(git(repo, envFile, home, ['rebase', 'main']).status).not.toBe(0);

    writeFileSync(join(repo, 'a.txt'), 'resolved\n');
    expect(git(repo, envFile, home, ['add', 'a.txt']).status).toBe(0);
    const result = git(repo, envFile, home, ['rebase', '--continue']);
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
    expect(existsSync(join(repo, '.git', 'rebase-apply'))).toBe(false);
  });
});
