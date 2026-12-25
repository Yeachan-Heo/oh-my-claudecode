import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The git guardrails refuse destructive forms that the block list missed, and read the text a shell is fed as a command.
// The guard is run as a real hook process with a JSON payload on stdin. The command text is data: it is never executed.
// Exit 2 means the guard refused the command.
const REPO_ROOT = resolve(__dirname, '..', '..');
const GUARD = join(REPO_ROOT, 'scripts', 'git-guardrails.mjs');
const DENY_STATUS = 2;

let root: string;
let home: string;
let repo: string;

function git(cwd: string, args: string[]): void {
  const r = spawnSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8', timeout: 20_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr)}`);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'git-guardrails-blokada-'));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init']);
  git(repo, ['branch', 'renamed']);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// Runs the guard the way the hook does: payload on stdin, only the variables it needs. Blocking is on (OMC_GIT_GUARDRAILS=1).
function runGuard(command: string, tool = 'Bash') {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_GIT_GUARDRAILS: '1',
  };
  const payload = JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo, session_id: 'git-guardrails-blokada-test' });
  return spawnSync(process.execPath, [GUARD], { input: payload, env, encoding: 'utf8', stdio: 'pipe', timeout: 20_000 });
}

// [D00906, D00907] Destructive forms that the block list did not cover.
const CHECKOUT_SWITCH_CASES: Array<[string, string]> = [
  ['D00906', 'git checkout -f main'],
  ['D00906', 'git switch -f main'],
  ['D00906', 'git switch --discard-changes main'],
  ['D00906', 'git checkout --pathspec-from-file=list.txt'],
];
const STASH_WORKTREE_BRANCH_CASES: Array<[string, string]> = [
  ['D00907', 'git stash drop'],
  ['D00907', 'git stash clear'],
  ['D00907', 'git worktree remove --force ../wt'],
  ['D00907', 'git branch -f main HEAD~1'],
  ['D00907', 'git branch -M renamed'],
];

describe('[D00906, D00907] git guardrails refuse discard and removal variants', () => {
  for (const [id, command] of [...CHECKOUT_SWITCH_CASES, ...STASH_WORKTREE_BRANCH_CASES]) {
    it(`[${id}] refuses: ${command}`, () => {
      const r = runGuard(command);
      expect(r.status, `${command} must be refused (exit ${DENY_STATUS}), stderr: ${String(r.stderr)}`).toBe(DENY_STATUS);
    }, 30_000);
  }
});

// [D158-N1, D00913] Text given to a shell by a here-string or a pipe is command text.
describe('[D158-N1, D00913] command text fed to a shell is read as a command', () => {
  it("[D158-N1] refuses a here-string: bash <<< 'git reset --hard'", () => {
    const r = runGuard("bash <<< 'git reset --hard'");
    expect(r.status, `here-string must be refused, stderr: ${String(r.stderr)}`).toBe(DENY_STATUS);
  }, 30_000);

  it("[D00913] refuses a pipe into a shell: echo 'git reset --hard' | sh", () => {
    const r = runGuard("echo 'git reset --hard' | sh");
    expect(r.status, `pipe into sh must be refused, stderr: ${String(r.stderr)}`).toBe(DENY_STATUS);
  }, 30_000);
});
