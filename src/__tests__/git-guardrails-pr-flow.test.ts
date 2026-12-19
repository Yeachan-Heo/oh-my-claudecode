import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const GUARD = resolve(__dirname, '..', '..', 'scripts', 'git-guardrails.mjs');
const RUN_CJS = resolve(__dirname, '..', '..', 'scripts', 'run.cjs');
const REPO_ROOT = resolve(__dirname, '..', '..');
const WORKER_BRANCH = 'omc-team/t/w1';

let root: string;
let repo: string;
let home: string;

// A git repository whose HEAD names the worker branch, so the guard can read the branch of the hook cwd.
function setBranch(branch: string): void {
  spawnSync('git', ['-C', repo, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`], { stdio: 'pipe' });
}

function runGuardFull(command: string, extraEnv: Record<string, string> = {}): { status: number | null; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.OMC_GIT_GUARDRAILS;
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_TEAM_PR_FLOW;
  Object.assign(env, extraEnv);
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const result = spawnSync(process.execPath, [GUARD], {
    input: payload,
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return { status: result.status, stderr: String(result.stderr) };
}

function runGuard(command: string, extraEnv: Record<string, string> = {}): number | null {
  return runGuardFull(command, extraEnv).status;
}

// The guard as Claude Code starts it: through run.cjs, with the plugin root set so that run.cjs runs it as a trusted worker hook.
function runGuardThroughRunCjs(command: string, extraEnv: Record<string, string> = {}): number | null {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_PLUGIN_ROOT: REPO_ROOT };
  delete env.OMC_GIT_GUARDRAILS;
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_TEAM_PR_FLOW;
  Object.assign(env, extraEnv);
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const result = spawnSync(process.execPath, [RUN_CJS, GUARD], {
    input: payload,
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return result.status;
}

const PR_FLOW_WORKER = { OMC_TEAM_PR_FLOW: '1', OMC_TEAM_WORKER: 't/w1' };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-guard-pr-flow-'));
  repo = join(root, 'repo');
  home = join(root, 'home');
  spawnSync('git', ['init', '-q', repo], { stdio: 'pipe' });
  setBranch(WORKER_BRANCH);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('git guardrails under the PR flow', () => {
  it('allows a push of the worker branch to its own remote branch', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push -u origin HEAD', PR_FLOW_WORKER)).toBe(0);
  });

  it('blocks a push to the base branch', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push origin main', PR_FLOW_WORKER)).toBe(2);
  });

  it('blocks a forced push of the worker branch', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push --force origin HEAD', PR_FLOW_WORKER)).toBe(2);
  });

  it('blocks a push from a branch other than the worker branch', () => {
    setBranch('feature/x');
    expect(runGuard('git push -u origin HEAD', PR_FLOW_WORKER)).toBe(2);
    setBranch(WORKER_BRANCH);
  });

  it('blocks a push that names another repository with -C', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git -C /tmp/elsewhere push origin HEAD', PR_FLOW_WORKER)).toBe(2);
  });

  it('blocks gh pr merge', () => {
    expect(runGuard('gh pr merge 12', PR_FLOW_WORKER)).toBe(2);
  });

  it('blocks gh pr merge chained after an allowed push', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push -u origin HEAD && gh pr merge 12', PR_FLOW_WORKER)).toBe(2);
  });

  it('keeps gh pr create and the worker push working', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('gh pr create --fill --base main', PR_FLOW_WORKER)).toBe(0);
  });

  it('is not switched off by OMC_GIT_GUARDRAILS=0', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('gh pr merge 12', { ...PR_FLOW_WORKER, OMC_GIT_GUARDRAILS: '0' })).toBe(2);
  });

  it('is not switched off by OMC_GIT_GUARDRAILS=0 on the hook path through run.cjs', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuardThroughRunCjs('gh pr merge 12', { ...PR_FLOW_WORKER, OMC_GIT_GUARDRAILS: '0' })).toBe(2);
    expect(runGuardThroughRunCjs('git push -u origin HEAD', { ...PR_FLOW_WORKER, OMC_GIT_GUARDRAILS: '0' })).toBe(0);
  });

  it('pushes only to origin, with one refspec that is the worker branch', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push upstream HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git push https://example.com/repo.git HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git push origin', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git push --repo origin main', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git push --repo=origin HEAD', PR_FLOW_WORKER)).toBe(2);
  });

  it('refuses a push that depends on the directory or the repository environment', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('cd .. && git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('GIT_DIR=/tmp/elsewhere git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git -c remote.origin.pushurl=/tmp/elsewhere push origin HEAD', PR_FLOW_WORKER)).toBe(2);
  });

  it('checks the command behind a shell reserved word or a wrapper option', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('for n in 1 2; do gh pr merge $n; done', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('if gh pr checks 1; then gh pr merge 1; fi', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('{ gh pr merge 1; }', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('! git push origin main', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('sudo -u root git push origin main', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('nice -n 5 gh pr merge 1', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard("env -S 'gh pr merge 1'", PR_FLOW_WORKER)).toBe(2);
  });

  it('does not count a redirection target as a push argument', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push -u origin HEAD 2>&1', PR_FLOW_WORKER)).toBe(0);
    expect(runGuard('git push origin HEAD > /tmp/omc-push.log', PR_FLOW_WORKER)).toBe(0);
    expect(runGuard('git push origin HEAD 2>/dev/null', PR_FLOW_WORKER)).toBe(0);
  });

  it('checks the command after a redirection placed before it', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('2>/dev/null gh pr merge 1', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('>/tmp/omc-out git push origin main', PR_FLOW_WORKER)).toBe(2);
  });

  it('refuses an allowed push that runs after a command which moves the branch', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git checkout -b other && git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git switch main; git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('gh pr checkout 1 && git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git add -A && git commit -m wip && git push origin HEAD', PR_FLOW_WORKER)).toBe(0);
  });

  // A quoted cd or GIT_ name is text, not a redirect; a read-only branch call is not a branch move.
  it('does not read quoted text or a read-only branch call as a redirect or a branch move', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git add -A && git commit -q -m "fix cd into worktree" && git push origin HEAD', PR_FLOW_WORKER)).toBe(0);
    expect(runGuard('echo "GIT_DIR=/tmp/x" && git push origin HEAD', PR_FLOW_WORKER)).toBe(0);
    expect(runGuard('git branch --show-current && git push origin HEAD', PR_FLOW_WORKER)).toBe(0);
    expect(runGuard('git branch newname && git push origin HEAD', PR_FLOW_WORKER)).toBe(0);
  });

  // The refusal names its cause, and the way out: the push goes in a command of its own.
  it('refuses a push after a directory or repository change, and says to split it', () => {
    setBranch(WORKER_BRANCH);
    for (const command of [
      'cd .. && git push origin HEAD',
      'GIT_DIR=/tmp/elsewhere git push origin HEAD',
      'env GIT_DIR=/tmp/elsewhere git push origin HEAD',
      'export GIT_DIR=/tmp/elsewhere; git push origin HEAD',
    ]) {
      expect(runGuard(command, PR_FLOW_WORKER), command).toBe(2);
    }
    expect(runGuardFull('cd .. && git push origin HEAD', PR_FLOW_WORKER).stderr).toContain('split the push into its own command');
  });

  it('refuses an allowed push after a branch change, and says to split it', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git pull --rebase && git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuard('git branch -m renamed && git push origin HEAD', PR_FLOW_WORKER)).toBe(2);
    expect(runGuardFull('git pull --rebase && git push origin HEAD', PR_FLOW_WORKER).stderr).toContain('split the push into its own command');
  });
});

describe('git guardrails without the PR flow', () => {
  it('still blocks a push with OMC_GIT_GUARDRAILS=1 and no worker', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push -u origin HEAD', { OMC_GIT_GUARDRAILS: '1' })).toBe(2);
  });

  it('allows a push with neither switch and no active mode', () => {
    setBranch(WORKER_BRANCH);
    expect(runGuard('git push -u origin HEAD')).toBe(0);
  });

  it('allows gh pr merge with neither switch', () => {
    expect(runGuard('gh pr merge 12')).toBe(0);
  });
});
