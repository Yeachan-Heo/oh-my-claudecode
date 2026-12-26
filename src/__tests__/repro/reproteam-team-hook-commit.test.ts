// Reproduction test for the team worker auto-commit hook (src/team/worker-commit-cadence.ts).
// Real git and real POSIX sh in a temp repo; no network, no claude process.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const local = join(wt, '.claude', 'settings.local.json');
  const path = existsSync(local) ? local : join(wt, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(path, 'utf-8')) as Settings;
  const commands = (settings.hooks?.PostToolUse ?? [])
    .flatMap((entry) => entry.hooks ?? [])
    .map((h) => h.command ?? '')
    .filter((c) => c.includes('git add'));
  expect(commands).toHaveLength(1);
  return commands[0]!;
}

describe('worker auto-commit hook: harness overlay files stay out of worker commits', () => {
  it('[D05836] [D219-N1] the PostToolUse auto-commit does not commit AGENTS.md or .claude/** files', async () => {
    await installPostToolUseHook(wt, 'worker-1');
    const command = autoCommitCommand();

    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 1;\n');
    writeFileSync(join(wt, 'AGENTS.md'), '# worker overlay\n');

    execFileSync('sh', ['-c', command], { cwd: wt, stdio: 'pipe' });

    const committed = git(['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(committed).toContain('src/app.ts');
    expect(committed).not.toContain('AGENTS.md');
    expect(committed.some((p) => p.startsWith('.claude/'))).toBe(false);
  }, 30_000);
});
