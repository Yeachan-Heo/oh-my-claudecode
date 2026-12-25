import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Repro of the git guardrails gaps (zakres PR, linie 105-137). The guard is run as a real hook process with a JSON payload on stdin.
// The command text is data: it is never executed. Exit 2 means the guard refused the command.
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const GUARD = join(REPO_ROOT, 'scripts', 'git-guardrails.mjs');
const HOOKS_JSON = join(REPO_ROOT, 'hooks', 'hooks.json');
const DENY_STATUS = 2;

let root: string;
let home: string;
let repo: string;

function git(cwd: string, args: string[]): void {
  const r = spawnSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8', timeout: 20_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr)}`);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 's5960-n2-'));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['-c', 'user.email=repro@example.invalid', '-c', 'user.name=repro', 'commit', '-q', '--allow-empty', '-m', 'init']);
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
  const payload = JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo, session_id: 'repro-s5960-n2' });
  return spawnSync(process.execPath, [GUARD], { input: payload, env, encoding: 'utf8', stdio: 'pipe', timeout: 20_000 });
}

// [D00906, D00907] Wariant poleceń niszczących, których blokada dziś nie łapie.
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

// [D158-N1, D00913] Tekst podany do powłoki przez here-string albo potok jest tekstem polecenia.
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

// [D00923] Matcher hooka git-guardrails musi obejmować PowerShell, bez utraty Monitor i sandboxa.
type HookEntry = { matcher?: unknown; hooks?: unknown };
function guardMatchers(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) guardMatchers(item, out);
  } else if (node && typeof node === 'object') {
    const entry = node as HookEntry;
    if (typeof entry.matcher === 'string' && JSON.stringify(entry.hooks ?? null).includes('git-guardrails.mjs')) {
      out.push(entry.matcher);
    }
    for (const value of Object.values(node)) guardMatchers(value, out);
  }
  return out;
}

describe('[D00923] PowerShell calls reach the git guardrails', () => {
  it('[D00923] hooks.json matcher of git-guardrails lists PowerShell', () => {
    const matchers = guardMatchers(JSON.parse(readFileSync(HOOKS_JSON, 'utf8')));
    expect(matchers.length, 'git-guardrails hook entries in hooks.json').toBeGreaterThan(0);
    for (const matcher of matchers) {
      const names = matcher.split('|');
      expect(names, `matcher ${matcher}`).toContain('PowerShell');
      expect(names, `matcher ${matcher} keeps Bash`).toContain('Bash');
      expect(names, `matcher ${matcher} keeps Monitor`).toContain('Monitor');
    }
  });

  it('[D00923] refuses a destructive command sent through a PowerShell call', () => {
    const r = runGuard('git reset --hard', 'PowerShell');
    expect(r.status, `PowerShell call must be refused, stderr: ${String(r.stderr)}`).toBe(DENY_STATUS);
  }, 30_000);
});
