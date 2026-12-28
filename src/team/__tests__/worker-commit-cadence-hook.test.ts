// Reproduction test for the team worker auto-commit hook (src/team/worker-commit-cadence.ts).
// Real git and real POSIX sh in a temp repo; no network, no claude process.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installPostToolUseHook } from '../../team/worker-commit-cadence.js';

let savedEnv: NodeJS.ProcessEnv;
let root: string;
let wt: string;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: wt, encoding: 'utf-8', stdio: 'pipe' });
}

beforeEach(() => {
  savedEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'reproteam-hook-'));
  const home = join(root, 'home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

  wt = join(root, 'worker-1');
  mkdirSync(wt, { recursive: true });
  git(['init', '-q', '-b', 'omc-team/demo/worker-1']);
  writeFileSync(join(wt, 'README.md'), 'base\n');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'base']);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true });
});

interface HookEntry { command?: string }
interface Settings { hooks?: { PostToolUse?: Array<{ hooks?: HookEntry[] }> } }

function autoCommitCommand(): string {
  const settings = JSON.parse(readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf-8')) as Settings;
  const commands = (settings.hooks?.PostToolUse ?? [])
    .flatMap((entry) => entry.hooks ?? [])
    .map((h) => h.command ?? '')
    .filter((c) => c.includes('git add'));
  expect(commands).toHaveLength(1);
  return commands[0]!;
}

describe('worker auto-commit hook: harness overlay files stay out of worker commits', () => {
  it('the PostToolUse auto-commit does not commit AGENTS.md or .claude/** files', async () => {
    await installPostToolUseHook(wt, 'worker-1');
    const command = autoCommitCommand();

    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 1;\n');
    writeFileSync(join(wt, 'AGENTS.md'), '# worker overlay\n');
    mkdirSync(join(wt, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(wt, '.claude', 'commands', 'review.md'), '# review\n');

    execFileSync('sh', ['-c', command], { cwd: wt, stdio: 'pipe' });

    const committed = git(['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(committed).toContain('src/app.ts');
    expect(committed).not.toContain('AGENTS.md');
    expect(committed).toContain('.claude/commands/review.md');
    expect(committed).not.toContain('.claude/settings.local.json');
  }, 30_000);

  it('refuses to install over a settings.local.json it cannot parse, and leaves the file as it was', async () => {
    mkdirSync(join(wt, '.claude'), { recursive: true });
    writeFileSync(join(wt, '.claude', 'settings.local.json'), '{"hooks": [');
    await expect(installPostToolUseHook(wt, 'worker-1')).rejects.toThrow(/is not valid JSON/);
    expect(readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf-8')).toBe('{"hooks": [');
  });

  it('commits the worker work when the repo git-ignores .claude/ and AGENTS.md', async () => {
    writeFileSync(join(wt, '.gitignore'), '.claude/\nAGENTS.md\n');
    git(['add', '.gitignore']);
    git(['commit', '-q', '-m', 'ignore harness files']);
    await installPostToolUseHook(wt, 'worker-1');
    const command = autoCommitCommand();

    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 1;\n');
    writeFileSync(join(wt, 'AGENTS.md'), '# worker overlay\n');
    mkdirSync(join(wt, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(wt, '.claude', 'commands', 'review.md'), '# review\n');

    execFileSync('sh', ['-c', command], { cwd: wt, stdio: 'pipe' });

    const committed = git(['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(committed).toEqual(['src/app.ts']);
  }, 30_000);

  it('stages changes outside the cwd subdirectory when the hook runs from a subdirectory', async () => {
    await installPostToolUseHook(wt, 'worker-1');
    const command = autoCommitCommand();

    mkdirSync(join(wt, 'pkg', 'a'), { recursive: true });
    mkdirSync(join(wt, 'pkg', 'b'), { recursive: true });
    writeFileSync(join(wt, 'pkg', 'a', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(wt, 'pkg', 'b', 'b.ts'), 'export const b = 1;\n');
    writeFileSync(join(wt, 'root.ts'), 'export const root = 1;\n');
    writeFileSync(join(wt, 'AGENTS.md'), '# worker overlay\n');

    execFileSync('sh', ['-c', command], { cwd: join(wt, 'pkg', 'a'), stdio: 'pipe' });

    const committed = git(['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(committed.sort()).toEqual(['pkg/a/a.ts', 'pkg/b/b.ts', 'root.ts']);
    expect(committed).not.toContain('AGENTS.md');
    expect(committed.some((p) => p.endsWith('settings.local.json'))).toBe(false);
  }, 30_000);
});

describe('worker auto-commit hook: git rebase --apply guard', () => {
  it('does not commit while a git rebase --apply is in progress, and commits once it ends', async () => {
    await installPostToolUseHook(wt, 'worker-1');
    const command = autoCommitCommand();
    const head = git(['rev-parse', 'HEAD']);

    // git rev-parse --git-path may print a path relative to the worktree, so resolve it against wt.
    const applyDir = resolve(wt, git(['rev-parse', '--git-path', 'rebase-apply']).trim());
    mkdirSync(applyDir, { recursive: true });
    writeFileSync(join(wt, 'app.ts'), 'export const app = 1;\n');

    execFileSync('sh', ['-c', command], { cwd: wt, stdio: 'pipe' });
    expect(git(['rev-parse', 'HEAD'])).toBe(head);

    rmSync(applyDir, { recursive: true, force: true });
    execFileSync('sh', ['-c', command], { cwd: wt, stdio: 'pipe' });
    expect(git(['rev-parse', 'HEAD'])).not.toBe(head);
  }, 30_000);
});
