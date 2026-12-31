import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runtimeMocks = vi.hoisted(() => ({
  shutdownTeamV2: vi.fn(async (_teamName: string, _cwd: string, _options: unknown) => ({ outcome: 'cleaned' as const })),
}));

const tmuxMocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
  tmuxCmdAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
}));

vi.mock('../runtime-v2.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime-v2.js')>(),
  shutdownTeamV2: runtimeMocks.shutdownTeamV2,
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: tmuxMocks.tmuxExecAsync,
  tmuxCmdAsync: tmuxMocks.tmuxCmdAsync,
}));

import { executeTeamApiOperation } from '../api-interop.js';
import { findActiveTeamsV2 } from '../runtime-v2.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

/**
 * A team started from a subdirectory of a git repository belongs to the
 * repository root. These tests drive the public team API and the active-team
 * listing against real git repositories under a temporary directory. The
 * runtime shutdown is mocked; it stands in for the runtime's own cleanup and
 * only its target directory is asserted here.
 */

const TEAM = 'anchor-team';
const WORKER = 'worker-1';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_STATE_DIR',
  'OMC_TEAM_STATE_ROOT',
  'OMC_TEAM_LEADER_CWD',
  'OMC_TEAM_WORKER',
  'OMX_TEAM_STATE_ROOT',
  'OMX_TEAM_WORKER',
];

let previousEnv: Record<string, string | undefined> = {};
let tempDir = '';
let repo = '';
let sub = '';
let linked = '';
let foreign = '';
let repoReal = '';
let linkedReal = '';
let foreignReal = '';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function teamRootAt(repositoryRoot: string): string {
  return join(repositoryRoot, '.omc', 'state', 'team', TEAM);
}

/**
 * Creates the team the way the runtime derives its location: the state root
 * comes from createTeamInstanceBinding for the given cwd, so a team started
 * from a subdirectory is written where the code places it.
 */
function seedTeam(cwd: string): { stateRoot: string; instanceId: string } {
  const binding = createTeamInstanceBinding({ teamName: TEAM, cwd });
  mkdirSync(join(binding.state_root, 'tasks'), { recursive: true });
  mkdirSync(join(binding.state_root, 'mailbox'), { recursive: true });
  writeFileSync(join(binding.state_root, 'config.json'), JSON.stringify({
    name: TEAM,
    instance_id: binding.instance_id,
    leader_cwd: cwd,
    team_state_root: binding.state_root,
    lifecycle_state: 'active',
    task: 'subdirectory anchor test',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'anchor-session',
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-03-06T00:00:00.000Z',
    next_task_id: 2,
  }, null, 2));
  return { stateRoot: binding.state_root, instanceId: binding.instance_id };
}

function shutdownMockRemovesTeamState(): void {
  runtimeMocks.shutdownTeamV2.mockImplementationOnce(async (teamName: string, cwd: string) => {
    rmSync(join(cwd, '.omc', 'state', 'team', teamName), { recursive: true, force: true });
    return { outcome: 'cleaned' as const };
  });
}

describe('team state created from a repository subdirectory', () => {
  beforeEach(() => {
    previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];

    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-team-subdir-anchor-')));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;

    repo = join(tempDir, 'repo');
    sub = join(repo, 'pkg', 'inner');
    linked = join(tempDir, 'linked');
    foreign = join(tempDir, 'foreign');
    mkdirSync(sub, { recursive: true });
    mkdirSync(foreign, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked-branch', linked]);
    git(foreign, ['init', '-q']);

    repoReal = realpathSync(repo);
    linkedReal = realpathSync(linked);
    foreignReal = realpathSync(foreign);
    clearWorktreeCache();
    runtimeMocks.shutdownTeamV2.mockClear();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('lists the same active team from the repository root and from the subdirectory', async () => {
    seedTeam(sub);

    await expect(findActiveTeamsV2(sub)).resolves.toEqual([TEAM]);
    await expect(findActiveTeamsV2(repoReal)).resolves.toEqual([TEAM]);
  });

  it('writes a message sent from the root into the mailbox under the repository root only', async () => {
    seedTeam(sub);

    const result = await executeTeamApiOperation('send-message', {
      team_name: TEAM,
      from_worker: 'leader-fixed',
      to_worker: WORKER,
      body: 'message from the root',
    }, repoReal);

    expect(result).toMatchObject({ ok: true, operation: 'send-message' });
    const mailbox = JSON.parse(readFileSync(join(teamRootAt(repoReal), 'mailbox', `${WORKER}.json`), 'utf8')) as {
      messages: Array<{ body: string }>;
    };
    expect(mailbox.messages.map((message) => message.body)).toEqual(['message from the root']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('closes a team created from a subdirectory when cleanup runs from the root', async () => {
    const { instanceId } = seedTeam(sub);
    shutdownMockRemovesTeamState();

    const result = await executeTeamApiOperation('cleanup', { team_name: TEAM }, repoReal);

    expect(result).toEqual({ ok: true, operation: 'cleanup', data: { team_name: TEAM } });
    expect(runtimeMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, repoReal, { instanceId, closedBy: 'api' });
    expect(existsSync(teamRootAt(repoReal))).toBe(false);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('closes a team created from the root when cleanup runs from a subdirectory', async () => {
    const { instanceId } = seedTeam(repoReal);
    shutdownMockRemovesTeamState();

    const result = await executeTeamApiOperation('cleanup', { team_name: TEAM }, sub);

    expect(result).toEqual({ ok: true, operation: 'cleanup', data: { team_name: TEAM } });
    expect(runtimeMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, repoReal, { instanceId, closedBy: 'api' });
    expect(existsSync(teamRootAt(repoReal))).toBe(false);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('does not reach the team from a foreign repository or a linked worktree', async () => {
    const { stateRoot } = seedTeam(sub);
    const configPath = join(stateRoot, 'config.json');
    const configBefore = readFileSync(configPath, 'utf8');

    for (const other of [foreignReal, linkedReal]) {
      await expect(findActiveTeamsV2(other)).resolves.toEqual([]);

      const cleanup = await executeTeamApiOperation('cleanup', { team_name: TEAM }, other);
      expect(cleanup).toMatchObject({ ok: false, operation: 'cleanup' });

      const sent = await executeTeamApiOperation('send-message', {
        team_name: TEAM,
        from_worker: 'leader-fixed',
        to_worker: WORKER,
        body: 'message from elsewhere',
      }, other);
      expect(sent).toMatchObject({ ok: false, operation: 'send-message' });
      expect(existsSync(teamRootAt(other))).toBe(false);
    }

    expect(runtimeMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(existsSync(join(stateRoot, 'mailbox', `${WORKER}.json`))).toBe(false);
    await expect(findActiveTeamsV2(repoReal)).resolves.toEqual([TEAM]);
  });
});
