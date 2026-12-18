import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const GUARD = resolve(__dirname, '..', '..', 'scripts', 'git-guardrails.mjs');
const WORKER_BRANCH = 'omc-team/t/w1';

let root: string;
let repo: string;
let home: string;

// A git repository whose HEAD names the worker branch, so the guard can read the branch of the hook cwd.
function setBranch(branch: string): void {
  spawnSync('git', ['-C', repo, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`], { stdio: 'pipe' });
}

function runGuard(command: string, extraEnv: Record<string, string> = {}): number | null {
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
