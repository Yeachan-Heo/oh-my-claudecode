import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const GUARD = resolve(REPO_ROOT, 'scripts', 'git-guardrails.mjs');

let root: string;
let repo: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 's5962-n2-guard-'));
  repo = join(root, 'repo');
  home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  spawnSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
  spawnSync('git', ['-C', repo, '-c', 'user.email=repro@example.invalid', '-c', 'user.name=repro', 'commit', '-q', '--allow-empty', '-m', 'init'], { stdio: 'pipe' });
  spawnSync('git', ['-C', repo, 'branch', 'renamed'], { stdio: 'pipe' });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The PreToolUse guard as Claude Code starts it for a Bash call: the payload on stdin, the exit status 2 means refused.
function runGuard(command: string): { status: number | null; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  env.OMC_GIT_GUARDRAILS = '1';
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_TEAM_PR_FLOW;
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const result = spawnSync(process.execPath, [GUARD], {
    input: payload,
    cwd: repo,
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
  return { status: result.status, stderr: String(result.stderr) };
}

describe('git guardrails: destructive forms missing from the block list', () => {
  const refused: Array<[string, string]> = [
    ['checkout -f', 'git checkout -f main'],
    ['switch -f', 'git switch -f main'],
    ['switch --discard-changes', 'git switch --discard-changes main'],
    ['checkout --pathspec-from-file', 'git checkout --pathspec-from-file=paths.txt'],
    ['stash drop', 'git stash drop'],
    ['stash clear', 'git stash clear'],
    ['worktree remove --force', 'git worktree remove --force ../wt'],
    ['branch -f', 'git branch -f main HEAD~1'],
    ['branch -M', 'git branch -M renamed'],
  ];

  it.each(refused)('[D01101, D01099, D01111] refuses %s (exit 2)', (_label, command) => {
    const r = runGuard(command);
    expect(r.status, `${command}: ${r.stderr}`).toBe(2);
  });

  it('[D01101, D01099, D01111] the hooks.json matcher of the git guard also covers PowerShell', () => {
    const hooks = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ args?: string[] }> }> };
    };
    const guardEntries = hooks.hooks.PreToolUse.filter((entry) =>
      entry.hooks.some((h) => h.args?.some((arg) => arg.includes('git-guardrails'))),
    );
    expect(guardEntries.length).toBeGreaterThan(0);
    expect(guardEntries.flatMap((entry) => entry.matcher.split('|'))).toContain('PowerShell');
  });
});
