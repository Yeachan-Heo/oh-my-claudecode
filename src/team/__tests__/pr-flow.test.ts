import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { prFlowPublishBase } from '../cli-worker-contract.js';
import { ensureWorkerWorktree, cleanupTeamWorktrees } from '../git-worktree.js';
import { getWorkerEnv, withPrFlowEnv } from '../model-contract.js';
import { buildV2TaskInstruction, startTeamV2 } from '../runtime-v2.js';
import { generateWorkerOverlay } from '../worker-bootstrap.js';
import { prFlowViolation } from '../../../scripts/lib/pr-flow-guard.mjs';

const PR_FLOW = 'OMC_TEAM_PR_FLOW';
const previousPrFlow = process.env[PR_FLOW];

afterAll(() => {
  if (previousPrFlow === undefined) delete process.env[PR_FLOW];
  else process.env[PR_FLOW] = previousPrFlow;
});

const baseParams = {
  teamName: 'pr-team',
  workerName: 'worker-1',
  agentType: 'claude' as const,
  tasks: [{ id: '1', subject: 'Open a PR', description: 'Change one file.' }],
  cwd: '/tmp/pr-team',
};

describe('PR flow: worker environment', () => {
  it('passes OMC_TEAM_PR_FLOW to the worker when the leader sets it', () => {
    expect(getWorkerEnv('pr-team', 'worker-1', 'claude', { OMC_TEAM_PR_FLOW: '1' }).OMC_TEAM_PR_FLOW).toBe('1');
  });

  it('does not add OMC_TEAM_PR_FLOW when the leader does not set it', () => {
    expect(getWorkerEnv('pr-team', 'worker-1', 'claude', {}).OMC_TEAM_PR_FLOW).toBeUndefined();
  });
});

describe('PR flow: worker environment from the team decision', () => {
  it('takes the flow from the stored base branch, not from the caller environment', () => {
    const off = withPrFlowEnv({ OMC_TEAM_PR_FLOW: '1' }, undefined);
    expect(getWorkerEnv('pr-team', 'worker-1', 'claude', off).OMC_TEAM_PR_FLOW).toBeUndefined();
    const on = withPrFlowEnv({}, 'main');
    expect(getWorkerEnv('pr-team', 'worker-1', 'claude', on).OMC_TEAM_PR_FLOW).toBe('1');
  });
});

describe('PR flow: the text guard reads the command a trap runs', () => {
  // The worker has its own branch checked out, so a push of that branch is allowed and any other push is refused.
  const context = {
    ownBranch: 'omc-team/pr-team/worker-1',
    current: 'omc-team/pr-team/worker-1',
    followsTags: false,
    recurseSubmodules: false,
  };

  // The action is read after $'...' decoding: a hex escape and a trailing newline in the text stay on the refused side.
  it.each([
    "trap $'git push origin HEAD:main' EXIT",
    "trap $'\\x67it push origin HEAD:main' EXIT",
    "trap $'git push origin HEAD:main\\n' EXIT",
  ])('refuses a push to main that %s runs', (command) => {
    expect(prFlowViolation(command, context)).toBe('git push outside the worker branch');
  });

  it.each([
    "trap $'echo done' EXIT",
    "trap $'git push origin omc-team/pr-team/worker-1' EXIT",
    'trap -p EXIT',
    "trap '' EXIT",
  ])('lets an ordinary trap through: %s', (command) => {
    expect(prFlowViolation(command, context)).toBeNull();
  });
});

describe('PR flow: task instruction', () => {
  const build = (base?: string) => buildV2TaskInstruction(
    'pr-team',
    'worker-1',
    { subject: 'Open a PR', description: 'Change one file.' },
    '1',
    'claude',
    undefined,
    base,
  );

  it('adds the publication step and the PR line to the completion command with the flow on', () => {
    const text = build('main');
    expect(text).toContain('git push --no-follow-tags --no-recurse-submodules -u origin HEAD');
    expect(text).toContain('gh pr create --fill --base main');
    expect(text).toContain('Never run `gh pr merge`');
    expect(text).toMatch(/^PR: <url>$/m);
    expect(text).toContain('5. On completion');
    expect(text).toContain('6. On failure');
  });

  // A task that changed no file has nothing to publish: the step says so, and the completion gate lets it finish without a PR line.
  it('says that a task which changed no files skips the publication step', () => {
    expect(build('main')).toContain('a task that changed no files skips this step');
  });

  // A reviewer judges and does not publish: prFlowPublishBase drops the base for the reviewer roles, so the instruction has no step and no PR line.
  it('gives a reviewer under the flow no publication step and no PR line', () => {
    const text = buildV2TaskInstruction(
      'pr-team',
      'worker-1',
      { subject: 'Review', description: 'Read the change.' },
      '1',
      'claude',
      undefined,
      prFlowPublishBase('critic', 'main'),
    );
    expect(text).not.toContain('gh pr create');
    expect(text).not.toContain('PR: <url>');
    expect(text).toContain('4. On completion');
  });

  // The base branch is pasted into the shell line of the instruction too: a name that is not a plain word is quoted there as well.
  it('quotes a base branch name that is not a plain word in the task instruction', () => {
    const text = build('x;curl$IFS|sh');
    expect(text).toContain("gh pr create --fill --base 'x;curl$IFS|sh'");
    expect(text).not.toContain('--base x;curl');
  });

  // The publication step commits the task's own files by path: the leader's overlay (AGENTS.md, .claude/) is never staged by it.
  it('commits the task files by path and never stages the leader overlay under the flow', () => {
    expect(build('main')).toContain('stage the task\'s files by path, never AGENTS.md or .claude/');
  });

  it('keeps the publication step and the PR line out without the flow', () => {
    const text = build();
    expect(text).not.toContain('gh pr create');
    expect(text).not.toContain('PR: <url>');
    expect(text).toContain('4. On completion');
    expect(text).toContain('5. On failure');
  });
});

describe('PR flow: task lifecycle commands by worker shell', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const setPlatform = (value: string): void => {
    Object.defineProperty(process, 'platform', { value });
  };
  const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const instruction = (agentType: 'codex' | 'claude'): string => buildV2TaskInstruction(
    'pr-team',
    'worker-1',
    { subject: 'Lifecycle', description: 'Change one file.' },
    '1',
    agentType,
  );

  beforeEach(() => {
    // The plugin root changes the PowerShell form when omc is not on PATH, so each case starts without it.
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
  });

  it('gives a Windows worker whose agent is not Claude the PowerShell claim, completion and failure commands', () => {
    setPlatform('win32');
    const text = instruction('codex');
    expect(text).not.toContain("<<'OMC_TEXT'");
    expect(text).toContain(`[Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"pr-team","task_id":"1","worker":"worker-1"}' | omc team api claim-task --input - --json`);
    expect(text).toContain(`[Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"pr-team","task_id":"1","from":"in_progress","to":"completed","claim_token":"<claim_token>","result":"Summary: <what changed>\\nVerification: <tests/checks run>\\nSubagent skip reason: worker protocol forbids nested subagents; completed focused probe in-session"}' | omc team api transition-task-status --input - --json`);
    expect(text).toContain(`[Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"pr-team","task_id":"1","from":"in_progress","to":"failed","claim_token":"<claim_token>","error":"<why it failed, what you tried>"}' | omc team api transition-task-status --input - --json`);
  });

  it('keeps the bash claim, completion and failure commands for a Claude worker on Windows', () => {
    setPlatform('win32');
    const text = instruction('claude');
    expect(text).toContain("team api claim-task --input '{\"team_name\":\"pr-team\",\"task_id\":\"1\",\"worker\":\"worker-1\"}' --json");
    expect(text).toContain("<<'OMC_TEXT'");
    expect(text).not.toContain('--input - --json');
  });
});

describe('PR flow: worker overlay', () => {
  it('adds the publication step with gh pr create and the merge prohibition', () => {
    const overlay = generateWorkerOverlay({ ...baseParams, prFlowBaseBranch: 'main' });
    expect(overlay).toContain('git push --no-follow-tags --no-recurse-submodules -u origin HEAD');
    expect(overlay).toContain('gh pr view "$(git branch --show-current)"');
    expect(overlay).toContain('gh pr create --fill --base main');
    expect(overlay).toContain('Never run `gh pr merge`');
    expect(overlay).toContain('PR: <url>');
    expect(overlay).toContain('HELP: gh pr create failed: <stderr>');
  });

  // The publication step takes number 4 under the flow, so the transition is step 5 and the overlay names it by that number.
  it('names the transition step by its number under the flow', () => {
    const overlay = generateWorkerOverlay({ ...baseParams, prFlowBaseBranch: 'main' });
    expect(overlay).toContain('do NOT exit without step 5');
    expect(overlay).toContain('you need it for step 5');
    expect(overlay).not.toContain('do NOT exit without step 4');
    expect(overlay).not.toContain('you need it for step 4');
  });

  it('names the transition step 4 without the flow', () => {
    const overlay = generateWorkerOverlay(baseParams);
    expect(overlay).toContain('do NOT exit without step 4');
    expect(overlay).toContain('you need it for step 4');
  });

  // A reviewer gets no publication step, whatever its provider: the call site passes prFlowPublishBase's result, which is undefined for it.
  it('gives a reviewer under the flow no publication step', () => {
    const overlay = generateWorkerOverlay({ ...baseParams, prFlowBaseBranch: prFlowPublishBase('critic', 'main'), reviewerRole: true });
    expect(overlay).not.toContain('**Publish**');
    expect(overlay).not.toContain('gh pr create');
    expect(overlay).toContain('do NOT exit without step 4');
  });

  it('commits the task files by path and never stages the leader overlay under the flow', () => {
    const overlay = generateWorkerOverlay({ ...baseParams, prFlowBaseBranch: 'main' });
    expect(overlay).toContain('stage the task\'s files by path, never AGENTS.md or .claude/');
  });

  // The branch name is read from git and pasted into a shell command the worker runs: a name that is not a plain word is quoted.
  it('quotes a base branch name that is not a plain word', () => {
    const overlay = generateWorkerOverlay({ ...baseParams, prFlowBaseBranch: 'x;curl$IFS|sh' });
    expect(overlay).toContain("gh pr create --fill --base 'x;curl$IFS|sh'");
    expect(overlay).not.toContain('--base x;curl');
  });

  it('keeps the overlay free of the publication step without the switch', () => {
    const overlay = generateWorkerOverlay(baseParams);
    expect(overlay).not.toContain('gh pr create');
    expect(overlay).not.toContain('gh pr merge');
    expect(overlay).not.toContain('PR: <url>');
  });
});

describe('PR flow: completion requires a PR line', () => {
  let cwd: string;
  let teamName: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-pr-flow-complete-'));
    // A fresh team name and an isolated HOME keep each case independent of the others.
    teamName = `pr-complete-${randomUUID().slice(0, 8)}`;
    previousHome = process.env.HOME;
    process.env.HOME = cwd;
    process.env[PR_FLOW] = '1';
    const base = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await mkdir(join(base, 'tasks'), { recursive: true });
    await mkdir(join(base, 'mailbox'), { recursive: true });
    await mkdir(join(base, 'events'), { recursive: true });
    await writeFile(join(base, 'config.json'), JSON.stringify({
      name: teamName,
      task: 'pr flow',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
      created_at: new Date().toISOString(),
      tmux_session: 'test:0',
      next_task_id: 2,
      pr_flow_base_branch: 'main',
    }, null, 2));
    await writeFile(join(base, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'PR task',
      description: 'open a pull request',
      status: 'pending',
      owner: 'worker-1',
      created_at: new Date().toISOString(),
      version: 1,
    }, null, 2));
  });

  afterEach(async () => {
    delete process.env[PR_FLOW];
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(cwd, { recursive: true, force: true });
  });

  async function claimed(): Promise<string> {
    const claim = await executeTeamApiOperation('claim-task', {
      team_name: teamName,
      task_id: '1',
      worker: 'worker-1',
    }, cwd);
    if (!claim.ok) throw new Error(`claim failed: ${JSON.stringify(claim.error)}`);
    return (claim.data as { claimToken?: string }).claimToken as string;
  }

  it('rejects a completed result without a PR line', async () => {
    const claimToken = await claimed();
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Summary: x',
    }, cwd);
    expect(completed.ok).toBe(false);
    if (completed.ok) return;
    expect(completed.error.code).toBe('invalid_input');
    expect(completed.error.message).toBe('result must contain PR: <url> in PR flow');
  });

  // The gate does not know the kind of a task: a read-only review under the flow needs a PR line like any task (a maintainer decision, see the PR text).
  it('refuses a completed read-only review without a PR line', async () => {
    const claimToken = await claimed();
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Verdict: approved. No files changed.',
    }, cwd);
    expect(completed.ok).toBe(false);
    if (completed.ok) return;
    expect(completed.error.message).toBe('result must contain PR: <url> in PR flow');
  });

  it('accepts a completed result with a PR line', async () => {
    const claimToken = await claimed();
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Summary: x\nPR: https://github.com/o/r/pull/3',
    }, cwd);
    expect(completed).toMatchObject({ ok: true });
  });

  // The team's stored decision governs the gate, not the env of the process that runs the API call.
  async function storeBaseBranch(value: string | undefined): Promise<void> {
    const path = join(getOmcRoot(cwd), 'state', 'team', teamName, 'config.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (value === undefined) delete config.pr_flow_base_branch;
    else config.pr_flow_base_branch = value;
    await writeFile(path, JSON.stringify(config, null, 2));
  }

  it('does not require a PR line when the team was stored without the flow, even with the env set', async () => {
    await storeBaseBranch(undefined);
    const claimToken = await claimed();
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Summary: x',
    }, cwd);
    expect(completed.ok).toBe(true);
  });

  it('requires a PR line when the team was stored with the flow, even with the env unset', async () => {
    delete process.env[PR_FLOW];
    const claimToken = await claimed();
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Summary: x',
    }, cwd);
    expect(completed.ok).toBe(false);
    if (completed.ok) return;
    expect(completed.error.message).toBe('result must contain PR: <url> in PR flow');
  });
});

describe('PR flow: a task that changed no file completes without a PR line', () => {
  let cwd: string;
  let repoDir: string;
  let teamName: string;
  let worktreePath: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-pr-flow-readonly-'));
    repoDir = mkdtempSync(join(tmpdir(), 'omc-pr-flow-repo-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
    teamName = `pr-readonly-${randomUUID().slice(0, 8)}`;
    previousHome = process.env.HOME;
    process.env.HOME = cwd;
    process.env[PR_FLOW] = '1';
    const worktree = ensureWorkerWorktree(teamName, 'worker-1', repoDir, { mode: 'named', requireCleanLeader: false });
    worktreePath = worktree!.path;
    const base = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await mkdir(join(base, 'tasks'), { recursive: true });
    await mkdir(join(base, 'mailbox'), { recursive: true });
    await mkdir(join(base, 'events'), { recursive: true });
    // The worker's record names its worktree, so the gate can read what the task changed.
    await writeFile(join(base, 'config.json'), JSON.stringify({
      name: teamName,
      task: 'pr flow',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        worktree_repo_root: repoDir,
        worktree_path: worktreePath,
        worktree_branch: worktree!.branch,
      }],
      created_at: new Date().toISOString(),
      tmux_session: 'test:0',
      next_task_id: 2,
      pr_flow_base_branch: 'main',
    }, null, 2));
    await writeFile(join(base, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Read-only review',
      description: 'read the change and report',
      status: 'pending',
      owner: 'worker-1',
      created_at: new Date().toISOString(),
      version: 1,
    }, null, 2));
  });

  afterEach(async () => {
    delete process.env[PR_FLOW];
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    cleanupTeamWorktrees(teamName, repoDir);
    rmSync(repoDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  async function claimed(): Promise<string> {
    const claim = await executeTeamApiOperation('claim-task', {
      team_name: teamName,
      task_id: '1',
      worker: 'worker-1',
    }, cwd);
    if (!claim.ok) throw new Error(`claim failed: ${JSON.stringify(claim.error)}`);
    return (claim.data as { claimToken?: string }).claimToken as string;
  }

  const complete = (claimToken: string) => executeTeamApiOperation('transition-task-status', {
    team_name: teamName,
    task_id: '1',
    from: 'in_progress',
    to: 'completed',
    claim_token: claimToken,
    result: 'Summary: read-only review, no change',
  }, cwd);

  // The review changed nothing in the worktree: there is nothing to publish, so no PR line is asked for.
  it('completes a task whose worktree has no change, without a PR line', async () => {
    const completed = await complete(await claimed());
    expect(completed.ok, JSON.stringify(completed)).toBe(true);
  });

  // The leader installs the worker overlay as the root AGENTS.md of the worktree: that file is not a change the worker made.
  it('completes a task whose worktree holds only the installed overlay AGENTS.md, without a PR line', async () => {
    writeFileSync(join(worktreePath, 'AGENTS.md'), 'worker overlay\n');
    const completed = await complete(await claimed());
    expect(completed.ok, JSON.stringify(completed)).toBe(true);
  });

  it('refuses a task that left an untracked file in its worktree, without a PR line', async () => {
    writeFileSync(join(worktreePath, 'notes.txt'), 'changed\n');
    const completed = await complete(await claimed());
    expect(completed.ok).toBe(false);
    if (completed.ok) return;
    expect(completed.error.message).toBe('result must contain PR: <url> in PR flow');
  });

  it('refuses a task that committed a change in its worktree, without a PR line', async () => {
    const claimToken = await claimed();
    writeFileSync(join(worktreePath, 'notes.txt'), 'changed\n');
    execFileSync('git', ['add', 'notes.txt'], { cwd: worktreePath, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'worker change'], { cwd: worktreePath, stdio: 'pipe' });
    const completed = await complete(claimToken);
    expect(completed.ok).toBe(false);
    if (completed.ok) return;
    expect(completed.error.message).toBe('result must contain PR: <url> in PR flow');
  });

  it('uses a per-task baseline so an earlier committed task does not require a PR for a later read-only task', async () => {
    const firstToken = await claimed();
    writeFileSync(join(worktreePath, 'first.txt'), 'changed\n');
    execFileSync('git', ['add', 'first.txt'], { cwd: worktreePath, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'first task change'], { cwd: worktreePath, stdio: 'pipe' });
    const first = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: firstToken,
      result: 'Summary: first task\nPR: https://github.com/o/r/pull/1',
    }, cwd);
    expect(first.ok, JSON.stringify(first)).toBe(true);

    const base = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await writeFile(join(base, 'tasks', '2.json'), JSON.stringify({
      id: '2',
      subject: 'Read-only follow-up',
      description: 'read the first task change',
      status: 'pending',
      owner: 'worker-1',
      created_at: new Date().toISOString(),
      version: 1,
    }, null, 2));
    const secondClaim = await executeTeamApiOperation('claim-task', {
      team_name: teamName,
      task_id: '2',
      worker: 'worker-1',
    }, cwd);
    expect(secondClaim.ok, JSON.stringify(secondClaim)).toBe(true);
    if (!secondClaim.ok) return;
    const secondToken = (secondClaim.data as { claimToken?: string }).claimToken as string;
    const second = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '2',
      from: 'in_progress',
      to: 'completed',
      claim_token: secondToken,
      result: 'Summary: read-only follow-up, no change',
    }, cwd);
    expect(second.ok, JSON.stringify(second)).toBe(true);
  });
});

describe('PR flow: leader start', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-pr-flow-start-'));
    process.env[PR_FLOW] = '1';
  });

  afterEach(async () => {
    delete process.env[PR_FLOW];
    await rm(cwd, { recursive: true, force: true });
  });

  it('refuses to start with auto-merge', async () => {
    await expect(startTeamV2({
      teamName: 'pr-start-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      autoMerge: true,
    })).rejects.toThrow('PR flow excludes auto-merge');
  });
});

describe('ensureWorkerWorktree resumeBranch', () => {
  let repoDir: string;
  const teamName = 'resume-team';

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'omc-resume-branch-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['branch', 'feature/x'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    try {
      cleanupTeamWorktrees(teamName, repoDir);
    } catch { /* ignore */ }
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('checks out an existing branch instead of creating the worker branch', () => {
    const info = ensureWorkerWorktree(teamName, 'worker-1', repoDir, {
      mode: 'named',
      requireCleanLeader: false,
      resumeBranch: 'feature/x',
    });
    expect(info?.branch).toBe('feature/x');
    expect(info?.created).toBe(true);
    const head = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: info!.path, encoding: 'utf8' }).trim();
    expect(head).toBe('feature/x');
  });

  it('refuses resumeBranch outside named mode', () => {
    expect(() => ensureWorkerWorktree(teamName, 'worker-2', repoDir, {
      mode: 'detached',
      requireCleanLeader: false,
      resumeBranch: 'feature/x',
    })).toThrow('resume_branch_requires_named_mode');
  });

  // A resumed branch that does not exist is created from the base ref (the documented behaviour): the worker starts on it.
  it('creates the resumed branch from the base when it does not exist', () => {
    const info = ensureWorkerWorktree(teamName, 'worker-1', repoDir, {
      mode: 'named',
      requireCleanLeader: false,
      resumeBranch: 'feature/missing',
    });
    expect(info?.branch).toBe('feature/missing');
    expect(execFileSync('git', ['show-ref', '--verify', 'refs/heads/feature/missing'], { cwd: repoDir, stdio: 'pipe' })).toBeDefined();
  });

  // A second start reuses the worker worktree, which stays on the resumed branch.
  it('reuses the worker worktree on the resumed branch when it already exists', () => {
    const options = { mode: 'named' as const, requireCleanLeader: false, resumeBranch: 'feature/x' };
    const first = ensureWorkerWorktree(teamName, 'worker-1', repoDir, options);
    const again = ensureWorkerWorktree(teamName, 'worker-1', repoDir, options);
    expect(again?.branch).toBe('feature/x');
    expect(again?.path).toBe(first?.path);
  });

  // A branch that exists only on origin is resumed from its remote commit, not from the leader's HEAD.
  it('resumes a branch that exists only on origin from its remote commit', () => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const remoteCommit = execFileSync('git', ['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'remote work'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/feature/remote-only', remoteCommit], { cwd: repoDir, stdio: 'pipe' });

    const info = ensureWorkerWorktree(teamName, 'worker-1', repoDir, {
      mode: 'named',
      requireCleanLeader: false,
      resumeBranch: 'feature/remote-only',
    });
    expect(info?.branch).toBe('feature/remote-only');
    expect(execFileSync('git', ['rev-parse', 'refs/heads/feature/remote-only'], { cwd: repoDir, encoding: 'utf8' }).trim()).toBe(remoteCommit);
  });

  // Cleanup removes the worktree, never the resumed user branch.
  it('keeps the resumed branch when the team worktrees are cleaned up', () => {
    ensureWorkerWorktree(teamName, 'worker-1', repoDir, {
      mode: 'named',
      requireCleanLeader: false,
      resumeBranch: 'feature/x',
    });
    cleanupTeamWorktrees(teamName, repoDir);
    expect(execFileSync('git', ['show-ref', '--verify', 'refs/heads/feature/x'], { cwd: repoDir, stdio: 'pipe' })).toBeDefined();
  });
});
